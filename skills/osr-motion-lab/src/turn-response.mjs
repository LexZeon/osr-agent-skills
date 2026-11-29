// Decode only the reply field into the OpenAI response consumed by OpenCode.
const maxInput = 32768;
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const stringLiteral = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"`;
const field = String.raw`"(?:intent|choice|operation|scope|instruction|ending)"\s*:\s*${stringLiteral}`;
const prefix = new RegExp(String.raw`^\s*\{\s*(?:${field}\s*,\s*){0,4}"reply"\s*:\s*"`);
const suffix = new RegExp(String.raw`^\s*(?:,\s*${field}\s*){0,4}\}\s*$`);
const fields = new RegExp(field, "g");
const escapes = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

function splitIntent(intent) {
  if (intent === "keep") return { choice: "keep", operation: "keep" };
  if (intent === "stop") return { choice: "follow", operation: "stop" };
  const match = /^(follow|partial|independent)_(cycle|edit|once)$/.exec(intent);
  if (!match) throw new Error("The model returned an invalid turn intent.");
  return { choice: match[1], operation: match[2] };
}

function decisionOf(turn, count) {
  const { scope } = turn;
  const compact = Object.hasOwn(turn, "intent");
  const legacyInstruction = Object.hasOwn(turn, "instruction");
  const hasEnding = compact && Object.hasOwn(turn, "ending");
  const expected = compact ? 2 + Number(legacyInstruction) + Number(hasEnding) : 4;
  if (count !== expected || Object.keys(turn).length !== count + 1 ||
      !["current", "only_L0", "all_axes"].includes(scope) ||
      (legacyInstruction && typeof turn.instruction !== "string") ||
      (hasEnding && typeof turn.ending !== "string")) {
    throw new Error("The model returned an invalid turn decision.");
  }
  let { choice, operation } = turn;
  if (compact) {
    ({ choice, operation } = splitIntent(turn.intent));
  } else {
    const intent = choice === "keep" && operation === "keep" ? "keep" :
      choice === "follow" && operation === "stop" ? "stop" : choice + "_" + operation;
    splitIntent(intent);
  }
  return { choice, operation, scope, instruction: "", ...(hasEnding ? {ending: turn.ending} : {}) };
}

class Turn {
  raw = "";
  index = -1;
  end = -1;
  precedingFields = 0;
  operation = null;
  decision = null;
  decoded = "";
  visible = "";

  append(piece) {
    this.raw += piece;
    if (this.raw.length > maxInput) throw new Error("The turn exceeds the response buffer.");
    if (this.index < 0) {
      const match = prefix.exec(this.raw);
      if (!match) return "";
      this.index = match[0].length;
      this.precedingFields = (match[0].match(fields) || []).length;
      const head = JSON.parse(match[0] + '"}');
      this.operation = Object.hasOwn(head, "intent") ? splitIntent(head.intent).operation : head.operation;
    }

    // An inner JSON escape can span model tokens, independently of SSE byte boundaries.
    while (this.end < 0 && this.index < this.raw.length) {
      let char = this.raw[this.index];
      if (char === '"') {
        this.end = ++this.index;
        break;
      }
      if (char === "\\") {
        const escape = this.raw[this.index + 1];
        if (escape === undefined) break;
        if (escape === "u") {
          const hex = this.raw.slice(this.index + 2, this.index + 6);
          if (hex.length < 4) break;
          if (!/^[\da-fA-F]{4}$/.test(hex)) throw new Error("Invalid Unicode escape in reply.");
          char = String.fromCharCode(parseInt(hex, 16));
          this.index += 5;
        } else {
          if (!Object.hasOwn(escapes, escape)) throw new Error("Invalid JSON escape in reply.");
          char = escapes[escape];
          this.index++;
        }
      } else if (char.charCodeAt(0) < 32) {
        throw new Error("Invalid control character in reply.");
      }
      this.decoded += char;
      this.index++;
    }
    return this.show();
  }

  show() {
    let text = this.decoded;
    if (this.end < 0) text = text.replace(/[\uD800-\uDBFF]$/, "");
    if (/[\uD800-\uDFFF]/u.test(text)) throw new Error("Invalid surrogate in reply.");
    text = text.trim();
    // If the provider reordered keys, chat can release its remaining sentences at finish.
    if (this.operation !== "keep" && text) {
      text = text.split(/[<`{\[\r\n]/u, 1)[0].trimEnd();
      if (text) text = sentences.segment(text)[Symbol.iterator]().next().value.segment.trimEnd();
    }
    if (!text.startsWith(this.visible)) return "";
    const added = text.slice(this.visible.length);
    this.visible = text;
    return added;
  }

  finish() {
    const tail = this.raw.slice(this.end);
    if (this.end < 0 || !suffix.test(tail)) {
      throw new Error("Incomplete or malformed turn response.");
    }
    this.decision = decisionOf(JSON.parse(this.raw), this.precedingFields + (tail.match(fields) || []).length);
    this.operation = this.decision.operation;
    const added = this.show();
    if (!/[^\p{C}\p{Z}\p{M}]/u.test(this.visible)) throw new Error("The turn has no visible reply.");
    // The planner must execute the choice the user actually saw, including with legacy envelopes.
    if (this.decision.choice === "partial" || this.decision.choice === "independent") {
      this.decision.instruction = this.visible;
    }
    return added;
  }
}

function responseInit(response) {
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "etag", "content-md5"]) headers.delete(name);
  return { status: response.status, statusText: response.statusText, headers };
}

function publicMessage(message, content, thinking) {
  const result = {};
  if (typeof message?.role === "string") result.role = message.role;
  if (content) result.content = content;
  // A provider's reasoning trace is independent of the structured reply.
  // Never interpret it as an operational decision, even when displayed.
  if (thinking) {
    for (const name of ["reasoning_content", "reasoning"]) {
      if (typeof message?.[name] === "string" && message[name]) result[name] = message[name];
    }
  }
  return result;
}

function stream(body, { onDecision, onText, thinking }) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const turn = new Turn();
  let pending = "";
  let stopped = false;
  let completed = false;
  let failed = false;

  function complete() {
    if (failed || completed) return;
    if (!stopped) throw new Error("The turn ended without a successful stop.");
    completed = true;
    onDecision?.(turn.decision);
  }

  function event(block) {
    const lines = block.split(/\r?\n/);
    const metadata = lines.filter(line => line !== "data" && !line.startsWith("data:"));
    const data = lines.filter(line => line === "data" || line.startsWith("data:"))
      .map(line => line.replace(/^data:?[ ]?/, "")).join("\n");
    if (!data) return block;
    if (data.trim() === "[DONE]") {
      complete();
      return block;
    }
    const packet = JSON.parse(data);
    if (packet.error) {
      failed = true;
      return block;
    }
    if (!Array.isArray(packet.choices)) return block;
    packet.choices = packet.choices.filter(choice => (choice.index ?? 0) === 0);
    for (const choice of packet.choices) {
      const original = choice.delta;
      const piece = original?.content;
      let added = "";
      if (!failed && typeof piece === "string" && piece) {
        if (stopped) throw new Error("Unexpected content after the turn finished.");
        added = turn.append(piece);
      }
      // Token log probabilities can include the unwrapped private decision.
      delete choice.logprobs;
      if (!failed && choice.finish_reason != null) {
        if (choice.finish_reason !== "stop") throw new Error("The turn did not finish successfully.");
        added += turn.finish();
        stopped = true;
      }
      choice.delta = publicMessage(original, added, thinking);
      if (added) onText?.(added);
    }
    return [...metadata, "data: " + JSON.stringify(packet)].join("\n");
  }

  function drain(controller) {
    let separator;
    while ((separator = /\r?\n\r?\n/.exec(pending))) {
      const block = pending.slice(0, separator.index);
      pending = pending.slice(separator.index + separator[0].length);
      controller.enqueue(encoder.encode(event(block) + "\n\n"));
    }
    if (pending.length > maxInput * 2) throw new Error("The turn event is too large.");
  }

  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      drain(controller);
    },
    flush(controller) {
      pending += decoder.decode();
      drain(controller);
      if (pending.trim()) controller.enqueue(encoder.encode(event(pending) + "\n\n"));
      complete();
    },
  }));
}

export async function unpackTurnResponse(response, callbacks = {}) {
  if (!response.ok || !response.body) return response;
  const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type === "text/event-stream") return new Response(stream(response.body, callbacks), responseInit(response));
  if (type !== "application/json") throw new Error("Unsupported turn response format.");
  const packet = await response.json();
  if (!packet.error) {
    const choice = packet.choices?.find(item => (item.index ?? 0) === 0);
    if (choice?.finish_reason !== "stop") throw new Error("The turn did not finish successfully.");
    const turn = new Turn();
    turn.append(typeof choice.message?.content === "string" ? choice.message.content : "");
    turn.finish();
    choice.message = publicMessage(choice.message, turn.visible, callbacks.thinking);
    delete choice.logprobs;
    packet.choices = [choice];
    callbacks.onText?.(turn.visible);
    callbacks.onDecision?.(turn.decision);
  }
  return new Response(JSON.stringify(packet), responseInit(response));
}
