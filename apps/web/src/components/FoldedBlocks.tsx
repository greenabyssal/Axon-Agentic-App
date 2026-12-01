import { Brain, ChevronRight, Film, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * Folded parts of an assistant message: the model's thinking and raw clip JSON. Both are kept
 * (open them to read), but closed by default so the answer stays readable.
 */

function Fold({ summary, icon, children }: { summary: string; icon: ReactNode; children: ReactNode }) {
  return (
    <details className="group my-2 rounded-lg border border-zinc-800 bg-zinc-950/60 text-xs not-prose">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-zinc-500 select-none hover:text-zinc-300 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3 w-3 transition-transform group-open:rotate-90" />
        {icon}
        {summary}
      </summary>
      <div className="border-t border-zinc-800">{children}</div>
    </details>
  );
}

export function ThinkingBlock({ text, live }: { text: string; live: boolean }) {
  return (
    <Fold
      summary={live ? 'Thinking…' : 'Thought process'}
      icon={live ? <Loader2 className="h-3 w-3 animate-spin" /> : <Brain className="h-3 w-3" />}
    >
      <div className="max-h-80 overflow-y-auto px-3 py-2 leading-relaxed whitespace-pre-wrap text-zinc-400">
        {text || '…'}
      </div>
    </Fold>
  );
}

/** A ```json block that holds a clip list (objects with startSec/endSec). */
export function isClipJson(lang: string | undefined, code: string): boolean {
  return (!lang || /json/i.test(lang)) && /"startSec"\s*:/.test(code) && /"endSec"\s*:/.test(code);
}

export function ClipJsonBlock({ code, children }: { code: string; children: ReactNode }) {
  const count = (code.match(/"startSec"\s*:/g) ?? []).length;
  return (
    <Fold summary={`Clip data (${count} clip${count === 1 ? '' : 's'})`} icon={<Film className="h-3 w-3" />}>
      {children}
    </Fold>
  );
}
