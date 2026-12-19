import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { $, Context } from "koishi";
import type { NormalizedMessage } from "../perception/types";
import type { AliasRegistry } from "./aliases";
import type { BanBody, MioEventRow, ReactionBody, RecallBody } from "./event-store";
import type { ImagePart, ImageTransport } from "./image-transport";
import { renderBatch, type LogPart } from "./log-format";
import { estimateTokens, IMAGE_TOKENS } from "./tokens";
import type { ToolDefinition } from "./tools";

/**
 * 每个群一条只追加的 log，就是发给模型的上下文。条目一旦写入就不再改动：
 * 重新渲染（哪怕只是改了渲染代码）都会改变前缀、打掉缓存。
 * segment 是压缩代数：压缩后开新的一段，旧段保留作记录。
 */
/**
 * reminder：唤醒时发出的说话提醒，只管它后面那一轮。记下发出时的原文，以后原样发回、留在原位，
 * 前缀才不会因为提醒挪走而变化（Anthropic 上还会让后面的思考块失效）。
 *
 * prompt：提示词快照（人设 + 环境说明拼成的 system 和工具定义）。一段里第一份是这一段的开头，
 * Anthropic 请求的顶层 system / tools 整段都用它；之后工具定义改了再追加一份，发成对话中途的工具变更。
 */
export type LogRole = "user" | "assistant" | "tool" | "reminder" | "prompt";

export interface PromptSnapshot {
  system: string;
  tools: ToolDefinition[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface MioLogEntryRow {
  id: number;
  groupId: string;
  segment: number;
  role: LogRole;
  content: LogPart[];
  toolCalls: ToolCall[] | null;
  toolCallId: string | null;
  /** assistant 条目的推理内容（思考模式），原样发回以保持前缀稳定 */
  reasoning: string | null;
  /**
   * Anthropic 模型产生的 assistant 条目：响应 content 原样保存（含思考块和签名、fallback 块），
   * 之后发给 Anthropic 时原样发回。content / toolCalls 同时按原有形状填好，供工具循环和 OpenAI 兼容模型使用。
   */
  anthropicContent: BetaContentBlock[] | null;
  /** 有 anthropicContent 的条目：生成时 system 和 tools 的指纹，判断其中的思考块还能不能原样发回 */
  promptDigest: string | null;
  /** prompt 条目的快照 */
  prompt: PromptSnapshot | null;
  /** user 批次覆盖到的最后一个事件 seq */
  lastSeq: number | null;
  tokens: number;
  createdAt: number;
}

declare module "koishi" {
  interface Tables {
    "mio.log_entry": MioLogEntryRow;
  }
}

export function extendLogTable(ctx: Context): void {
  ctx.model.extend("mio.log_entry", {
    id: "unsigned",
    groupId: "string(63)",
    segment: "unsigned",
    role: "string(15)",
    content: "json",
    toolCalls: { type: "json", nullable: true },
    toolCallId: { type: "string", length: 63, nullable: true },
    reasoning: { type: "text", nullable: true },
    anthropicContent: { type: "json", nullable: true },
    promptDigest: { type: "string", length: 64, nullable: true },
    prompt: { type: "json", nullable: true },
    lastSeq: { type: "unsigned", nullable: true },
    tokens: "unsigned",
    createdAt: "unsigned(8)",
  }, {
    autoInc: true,
    primary: "id",
  });
}

export type ChatMessage =
  | { role: "user"; content: string | ({ type: "text"; text: string } | ImagePart)[] }
  | {
    role: "assistant";
    content: string | null;
    tool_calls?: ToolCall[];
    reasoning_content?: string;
    /** 不是 OpenAI 的字段：只给 Anthropic 转换用，发给 OpenAI 兼容接口前要去掉 */
    anthropicContent?: BetaContentBlock[];
    /** 和 anthropicContent 一起：生成时 system 和 tools 的指纹（旧条目没有） */
    promptDigest?: string;
  }
  | { role: "tool"; tool_call_id: string; content: string }
  /** 不是 OpenAI 的角色：各供应商的请求构造各自处理（Anthropic 是只管一轮的 system 消息） */
  | { role: "reminder"; content: string }
  /** 不是 OpenAI 的角色：提示词快照，只有 Anthropic 的请求构造用 */
  | ({ role: "prompt" } & PromptSnapshot);

export interface NewLogEntry {
  role: LogRole;
  content: LogPart[];
  toolCalls?: ToolCall[];
  toolCallId?: string;
  reasoning?: string | null;
  anthropicContent?: BetaContentBlock[] | null;
  promptDigest?: string | null;
  prompt?: PromptSnapshot;
}

/** 每个群按它当前的模型用对应供应商的发图方式 */
export interface GroupImages {
  of(groupId: string): ImageTransport;
  /** 所有用到的发图方式（释放不再引用的图时逐个处理） */
  all: ImageTransport[];
}

/**
 * 一批里最早的消息等了这么久才被看到，就说明那段时间她没在看群（卡住、每次唤醒都失败、没启动）。
 * 正常时消息到了几十秒内就会唤醒；排在睡前整理或上一次唤醒后面也只是几分钟，一小时不会误报。
 */
const LATE_MS = 60 * 60_000;

function partsTokens(parts: LogPart[]): number {
  return parts.reduce((sum, p) => sum + (p.type === "text" ? estimateTokens(p.text) : IMAGE_TOKENS), 0);
}

function imageFiles(entries: Pick<MioLogEntryRow, "content">[]): string[] {
  return entries.flatMap((e) => e.content.flatMap((p) => (p.type === "image" ? [p.file] : [])));
}

export class AgentLog {
  private chains = new Map<string, Promise<unknown>>();

  constructor(
    private ctx: Context,
    private aliases: AliasRegistry,
    private options: {
      botName: string;
      images: GroupImages;
      maxBatchEvents: number;
      /** 给每批附上旁注（记忆的浮现）；在别名分配之后调用 */
      annotate?: (groupId: string, events: MioEventRow[]) => Promise<string[]>;
      groupName?: (groupId: string) => Promise<string | undefined>;
    },
  ) {}

  private serial<T>(groupId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(groupId) ?? Promise.resolve();
    const task = previous.then(run);
    this.chains.set(groupId, task.catch(() => {}));
    return task;
  }

  async currentSegment(groupId: string): Promise<number> {
    const max = await this.ctx.database.eval("mio.log_entry", (row) => $.max(row.segment), { groupId });
    return max ?? 1;
  }

  private async lastSeq(groupId: string): Promise<number> {
    const max = await this.ctx.database.eval("mio.log_entry", (row) => $.max(row.lastSeq), { groupId });
    return max ?? 0;
  }

  /** 把上一批之后的新事件渲染成一条 user 条目追加进 log；没有新事件时返回 null */
  appendPendingBatch(groupId: string): Promise<MioLogEntryRow | null> {
    return this.serial(groupId, async () => {
      const after = await this.lastSeq(groupId);
      // 澪自己发的话醒着时已经在 log 里（她的工具调用），不再当新消息给她看
      const pending = (await this.ctx.database.get("mio.event", { groupId, seq: { $gt: after } }, { sort: { seq: "asc" } })).filter((e) => !e.isBot);
      if (pending.length === 0) return null;

      const skipped = Math.max(0, pending.length - this.options.maxBatchEvents);
      const events = pending.slice(skipped) as MioEventRow[];
      const late = Date.now() - pending[0].timestamp >= LATE_MS ? { since: pending[0].timestamp, total: pending.length } : undefined;
      const content = await this.render(groupId, events, { skipped, late, annotate: true });
      return this.create(groupId, { role: "user", content }, events[events.length - 1].seq);
    });
  }

  /**
   * 开新的一段 log（压缩）：第一条是 preamble（群速写、交接）加最近 tailEvents 条消息原文。
   * lastSeq 沿用上一段，之后的批次从这里接着往下，不重复也不遗漏。
   */
  startSegment(groupId: string, preamble: string, tailEvents: number): Promise<MioLogEntryRow> {
    return this.serial(groupId, async () => {
      const segment = (await this.currentSegment(groupId)) + 1;
      const after = await this.lastSeq(groupId);
      // 她最后说的几句可能还没被哪一批带过（自己的话不进批次），一起带上；群友那边没看到的新消息留给下一批
      const ownAfter = await this.ctx.database.get("mio.event", { groupId, seq: { $gt: after }, isBot: true }, { sort: { seq: "asc" } });
      const seen = (await this.ctx.database.get("mio.event", { groupId, seq: { $lte: after } }, { sort: { seq: "desc" }, limit: tailEvents })).reverse();
      const tail = [...seen, ...ownAfter].slice(-tailEvents) as MioEventRow[];

      let content: LogPart[] = [{ type: "text", text: preamble }];
      if (tail.length > 0) {
        const [first, ...rest] = await this.render(groupId, tail, { skipped: 0, annotate: false });
        content = [{ type: "text", text: `${preamble}\n\n〔睡前最后看到的消息〕\n${(first as { text: string }).text}` }, ...rest];
      }
      return this.create(groupId, { role: "user", content }, after, segment);
    });
  }

  private async render(groupId: string, events: MioEventRow[], options: { skipped: number; late?: { since: number; total: number }; annotate: boolean }): Promise<LogPart[]> {
    const aliases = new Map<string, string>();
    const names = new Map<string, string>();
    const referenced = new Set<string>();
    for (const event of events) {
      if (event.kind === "recall") {
        referenced.add((event.body as RecallBody).recalledMessageId);
        continue;
      }
      if (event.kind === "ban") {
        const ban = event.body as BanBody;
        for (const userId of [ban.operatorId, ban.targetIsSelf ? null : ban.targetId]) {
          if (userId === null) continue;
          aliases.set(userId, await this.aliases.aliasOf(groupId, userId));
          const name = await this.aliases.nameOf(groupId, userId);
          if (name) names.set(userId, name);
        }
        continue;
      }
      if (event.kind === "mute") continue;
      if (event.kind === "reaction") {
        const reaction = event.body as ReactionBody;
        aliases.set(reaction.userId, await this.aliases.aliasOf(groupId, reaction.userId));
        const name = await this.aliases.nameOf(groupId, reaction.userId);
        if (name) names.set(reaction.userId, name);
        referenced.add(reaction.messageId);
        continue;
      }
      const msg = event.body as NormalizedMessage;
      if (!msg.isBot) aliases.set(msg.senderId, await this.aliases.aliasOf(groupId, msg.senderId, msg.sender));
      for (const m of msg.mentions) {
        if (m.isBot) continue;
        const known = m.displayName !== m.userId ? m.displayName : undefined;
        aliases.set(m.userId, await this.aliases.aliasOf(groupId, m.userId, known));
        const name = await this.aliases.nameOf(groupId, m.userId);
        if (name) names.set(m.userId, name);
      }
      // 没对上的官方 QQ 引用 messageId 为空；禁言和表情回应事件的 platformMessageId 也是空，不能拿空串去查
      if (msg.replyTo?.messageId) referenced.add(msg.replyTo.messageId);
    }

    const seqByMessageId = new Map<string, number>();
    if (referenced.size > 0) {
      const rows = await this.ctx.database.get("mio.event", { groupId, platformMessageId: { $in: [...referenced] } }, ["platformMessageId", "seq", "isBot"]);
      // 回复澪的消息照旧渲染成 ↩澪（你）「…」：她自己的话不在批次里，给编号她也对不上
      for (const row of rows) if (!row.isBot) seqByMessageId.set(row.platformMessageId, row.seq);
    }

    const annotations = options.annotate && this.options.annotate ? await this.options.annotate(groupId, events) : [];
    const groupName = await this.options.groupName?.(groupId);
    return renderBatch(events, { aliases, names, seqByMessageId, botName: this.options.botName, groupName, skipped: options.skipped, late: options.late, annotations });
  }

  /** 追加 assistant / tool 条目（agent 循环使用） */
  appendEntry(groupId: string, entry: NewLogEntry): Promise<MioLogEntryRow> {
    return this.serial(groupId, () => this.create(groupId, entry, null));
  }

  /**
   * 进程在工具执行途中重启时，最后一条 assistant 的 tool_calls 会缺结果，之后每次请求都会被接口拒绝。
   * 唤醒前给缺的调用补上"中断了"的结果，返回补了几条。缺结果的调用后面已经接了别的条目时，
   * 说明 log 的顺序已经乱了，补不了，直接报错。
   */
  closeInterruptedCalls(groupId: string): Promise<number> {
    return this.serial(groupId, async () => {
      const entries = await this.entries(groupId);
      let last = entries.length - 1;
      while (last >= 0 && !(entries[last].role === "assistant" && entries[last].toolCalls)) last--;
      if (last < 0) return 0;
      const after = entries.slice(last + 1);
      const answered = new Set(after.filter((e) => e.role === "tool").map((e) => e.toolCallId));
      const missing = entries[last].toolCalls!.filter((call) => !answered.has(call.id));
      if (missing.length === 0) return 0;
      if (after.some((e) => e.role !== "tool")) {
        throw new Error(`log entry ${entries[last].id}: tool calls ${missing.map((c) => c.id).join(", ")} have no results and later entries follow`);
      }
      for (const call of missing) {
        await this.create(groupId, {
          role: "tool",
          content: [{ type: "text", text: "（这一步没有结果：执行途中程序重启了，不确定有没有生效）" }],
          toolCallId: call.id,
        }, null);
      }
      return missing.length;
    });
  }

  private async create(groupId: string, entry: NewLogEntry, lastSeq: number | null, segment?: number): Promise<MioLogEntryRow> {
    const toolCallTokens = entry.toolCalls ? estimateTokens(JSON.stringify(entry.toolCalls)) : 0;
    return this.ctx.database.create("mio.log_entry", {
      groupId,
      segment: segment ?? (await this.currentSegment(groupId)),
      role: entry.role,
      content: entry.content,
      toolCalls: entry.toolCalls ?? null,
      toolCallId: entry.toolCallId ?? null,
      reasoning: entry.reasoning ?? null,
      // 思考块的签名不算 token，不计入 tokens，免得虚高提前触发睡前整理
      anthropicContent: entry.anthropicContent ?? null,
      promptDigest: entry.promptDigest ?? null,
      prompt: entry.prompt ?? null,
      lastSeq,
      // 发过的提醒之后不再显示（Anthropic 不计费，OpenAI 兼容的请求里不发），不计入 tokens；
      // 快照是顶层 system / tools 或一次工具变更，不算 log 本身的长度
      tokens: entry.role === "reminder" || entry.role === "prompt" ? 0 : partsTokens(entry.content) + toolCallTokens + (entry.reasoning ? estimateTokens(entry.reasoning) : 0),
      createdAt: Date.now(),
    });
  }

  /** 删掉当前段里从 id 这一条起（含）往后的条目，返回删了几条。用来撤回一次没完成的睡前整理 */
  discardFrom(groupId: string, id: number): Promise<number> {
    return this.serial(groupId, async () => {
      const segment = await this.currentSegment(groupId);
      const result = await this.ctx.database.remove("mio.log_entry", { groupId, segment, id: { $gte: id } });
      if (result.removed === undefined) throw new Error(`[${groupId}] 删除 log 条目时数据库没有报告删了几条`);
      return result.removed;
    });
  }

  async entries(groupId: string): Promise<MioLogEntryRow[]> {
    const segment = await this.currentSegment(groupId);
    return this.ctx.database.get("mio.log_entry", { groupId, segment }, { sort: { id: "asc" } });
  }

  async tokenCount(groupId: string): Promise<number> {
    const segment = await this.currentSegment(groupId);
    const sum = await this.ctx.database.eval("mio.log_entry", (row) => $.sum(row.tokens), { groupId, segment });
    return sum ?? 0;
  }

  /** 当前段的图片是否超出一次请求能带的量 */
  async overImageBudget(groupId: string): Promise<boolean> {
    return this.options.images.of(groupId).overBudget(imageFiles(await this.entries(groupId)));
  }

  /** 开新段之后：释放所有群当前段都不再引用的图（同一张图可能出现在好几个群里），返回释放了几张 */
  async releaseUnusedImages(): Promise<number> {
    // 这之后才准备好的图可能属于正在进行的唤醒，还没出现在下面读到的 log 里，不能动
    const before = Date.now();
    const current = await this.ctx.database.select("mio.log_entry")
      .groupBy("groupId", { segment: (row) => $.max(row.segment) })
      .execute();
    const keep = new Set<string>();
    for (const { groupId, segment } of current) {
      const entries = await this.ctx.database.get("mio.log_entry", { groupId, segment }, ["content"]);
      for (const file of imageFiles(entries)) keep.add(file);
    }
    let released = 0;
    for (const transport of this.options.images.all) released += await transport.release(keep, before);
    return released;
  }

  /** 转成 OpenAI 兼容的消息；文本-only 的 user 条目用字符串，保证同一条目每次序列化结果相同 */
  async toChatMessages(entries: MioLogEntryRow[]): Promise<ChatMessage[]> {
    const messages: ChatMessage[] = [];
    for (const e of entries) {
      const text = e.content.filter((p): p is { type: "text"; text: string } => p.type === "text").map((p) => p.text).join("\n");
      if (e.role === "tool") {
        if (!e.toolCallId) throw new Error(`log entry ${e.id}: tool result without toolCallId`);
        messages.push({ role: "tool", tool_call_id: e.toolCallId, content: text });
      } else if (e.role === "reminder") {
        messages.push({ role: "reminder", content: text });
      } else if (e.role === "prompt") {
        if (!e.prompt) throw new Error(`log entry ${e.id}: prompt entry without a snapshot`);
        messages.push({ role: "prompt", ...e.prompt });
      } else if (e.role === "assistant") {
        messages.push({
          role: "assistant",
          content: text || null,
          ...(e.toolCalls ? { tool_calls: e.toolCalls } : {}),
          ...(e.reasoning ? { reasoning_content: e.reasoning } : {}),
          ...(e.anthropicContent ? { anthropicContent: e.anthropicContent } : {}),
          ...(e.promptDigest ? { promptDigest: e.promptDigest } : {}),
        });
      } else if (e.content.every((p) => p.type === "text")) {
        messages.push({ role: "user", content: text });
      } else {
        const parts = [];
        for (const p of e.content) {
          parts.push(p.type === "text" ? { type: "text" as const, text: p.text } : await this.options.images.of(e.groupId).part(p.file));
        }
        messages.push({ role: "user", content: parts });
      }
    }
    return messages;
  }
}
