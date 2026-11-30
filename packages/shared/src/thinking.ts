/**
 * A model's "thinking" (reasoning) is kept in an assistant message as a leading
 * <think>...</think> block. The chat UI shows it folded; it is never sent back to the model.
 */

export const THINK_OPEN = '<think>';
export const THINK_CLOSE = '</think>';

export interface SplitThinking {
  /** Text inside every <think> block, joined by blank lines. */
  thinking: string;
  /** Everything outside the blocks. */
  answer: string;
  /** True while a block is still open (the model is still thinking, mid-stream). */
  open: boolean;
}

export function splitThinking(content: string): SplitThinking {
  const parts: string[] = [];
  let answer = '';
  let rest = content;
  let open = false;
  for (;;) {
    const start = rest.indexOf(THINK_OPEN);
    if (start === -1) {
      answer += rest;
      break;
    }
    answer += rest.slice(0, start);
    const afterOpen = rest.slice(start + THINK_OPEN.length);
    const end = afterOpen.indexOf(THINK_CLOSE);
    if (end === -1) {
      parts.push(afterOpen);
      open = true;
      break;
    }
    parts.push(afterOpen.slice(0, end));
    rest = afterOpen.slice(end + THINK_CLOSE.length);
  }
  return {
    thinking: parts.map((p) => p.trim()).filter(Boolean).join('\n\n'),
    answer: answer.replace(/^\s+/, ''),
    open,
  };
}

/** The message without its thinking, e.g. for chat history sent to the model. */
export function stripThinking(content: string): string {
  return content.includes(THINK_OPEN) ? splitThinking(content).answer : content;
}

/** Puts thinking in front of an answer as one block (no block when there is no thinking). */
export function withThinking(thinking: string, answer: string): string {
  const t = thinking.trim();
  return t ? `${THINK_OPEN}\n${t}\n${THINK_CLOSE}\n\n${answer}` : answer;
}
