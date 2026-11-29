import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Download, Loader2, Sparkles, Trash2, Upload } from 'lucide-react';
import type { SkillRecord } from '@agentapp/shared';
import { api } from '../../lib/api';

interface SkillsTabProps {
  skills: SkillRecord[];
  onChanged: () => Promise<void>;
}

export function SkillsTab({ skills, onChanged }: SkillsTabProps) {
  const [expandedSlug, setExpandedSlug] = useState<string | null>(null);
  const [editMarkdown, setEditMarkdown] = useState('');

  const [aiPrompt, setAiPrompt] = useState('');
  const [drafting, setDrafting] = useState(false);

  const [newSlug, setNewSlug] = useState('');
  const [newMarkdown, setNewMarkdown] = useState('');
  const [newSource, setNewSource] = useState<'local' | 'ai_drafted'>('local');

  const [importUrl, setImportUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleToggle = async (skill: SkillRecord) => {
    setError(null);
    try {
      await api.updateSkill(skill.slug, { enabled: !skill.enabled });
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle skill');
    }
  };

  const handleDelete = async (slug: string) => {
    setError(null);
    try {
      await api.deleteSkill(slug);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete skill');
    }
  };

  const handleSaveEdit = async (slug: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateSkill(slug, { rawMarkdown: editMarkdown });
      setExpandedSlug(null);
      setMessage(`Updated skill "${slug}".`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusy(false);
    }
  };

  const handleDraftWithAi = async (e: FormEvent) => {
    e.preventDefault();
    if (!aiPrompt.trim()) return;
    setDrafting(true);
    setError(null);
    setMessage(null);
    try {
      const draft = await api.draftSkill(aiPrompt.trim());
      setNewSlug(draft.suggestedSlug);
      setNewMarkdown(draft.rawMarkdown);
      setNewSource('ai_drafted');
      setMessage('AI draft ready below — review and click Save Skill to install.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to draft skill');
    } finally {
      setDrafting(false);
    }
  };

  const handleCreateSkill = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await api.saveSkill({
        slug: newSlug.trim().toLowerCase(),
        rawMarkdown: newMarkdown,
        source: newSource,
        enabled: true,
      });
      setNewSlug('');
      setNewMarkdown('');
      setNewSource('local');
      setMessage('Skill installed!');
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save skill');
    } finally {
      setBusy(false);
    }
  };

  const handleImportUrl = async (e: FormEvent) => {
    e.preventDefault();
    if (!importUrl.trim()) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await api.importSkillUrl(importUrl.trim());
      setImportUrl('');
      setMessage(`Imported "${saved.name}" from URL.`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'URL import failed');
    } finally {
      setBusy(false);
    }
  };

  const handleUploadFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await api.uploadSkillFile(file);
      setMessage(`Uploaded "${saved.name}".`);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 text-zinc-400">
        Instruction-only <code>SKILL.md</code> playbooks shape how your LLM analyzes tokens.
        No external scripts or code are ever executed.
      </div>

      {error && <p className="rounded bg-rose-950/60 px-3 py-2 text-rose-300">{error}</p>}
      {message && <p className="rounded bg-emerald-950/60 px-3 py-2 text-emerald-300">{message}</p>}

      <div className="space-y-2">
        <h2 className="font-semibold tracking-wide text-zinc-400 uppercase">
          Installed Skills ({skills.length})
        </h2>
        {skills.map((skill) => {
          const isOpen = expandedSlug === skill.slug;
          return (
            <div key={skill.slug} className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex min-w-0 cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={skill.enabled}
                    onChange={() => void handleToggle(skill)}
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-zinc-100">{skill.name}</span>
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                        {skill.source}
                      </span>
                    </div>
                    <p className="truncate text-zinc-400">{skill.description}</p>
                  </div>
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (isOpen) {
                        setExpandedSlug(null);
                      } else {
                        setExpandedSlug(skill.slug);
                        setEditMarkdown(skill.rawMarkdown);
                      }
                    }}
                    className="rounded border border-zinc-700 px-2 py-1 text-zinc-300 hover:bg-zinc-800"
                  >
                    {isOpen ? 'Close' : 'Edit'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(skill.slug)}
                    aria-label={`Delete ${skill.name}`}
                    className="rounded border border-zinc-800 p-1 text-zinc-400 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {isOpen && (
                <div className="mt-3 space-y-2 border-t border-zinc-800 pt-3">
                  <textarea
                    rows={8}
                    value={editMarkdown}
                    onChange={(e) => setEditMarkdown(e.target.value)}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-200"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSaveEdit(skill.slug)}
                    className="rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400"
                  >
                    Save Changes
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <form
        onSubmit={handleDraftWithAi}
        className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
      >
        <h3 className="flex items-center gap-1.5 font-semibold tracking-wide text-zinc-300 uppercase">
          <Sparkles className="h-3.5 w-3.5 text-amber-400" />
          Create Skill with AI
        </h3>
        <div className="flex gap-2">
          <input
            value={aiPrompt}
            onChange={(e) => setAiPrompt(e.target.value)}
            placeholder="e.g. Check Base memecoins for LP lock cues, high 5m buy velocity, and clean socials"
            className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100 focus:border-emerald-500/60 focus:outline-none"
          />
          <button
            type="submit"
            disabled={drafting || !aiPrompt.trim()}
            className="inline-flex items-center gap-1 rounded-lg bg-amber-400 px-3 py-1.5 font-semibold text-zinc-950 hover:bg-amber-300 disabled:opacity-50"
          >
            {drafting && <Loader2 className="h-3 w-3 animate-spin" />}
            Draft SKILL.md
          </button>
        </div>
      </form>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <form
          onSubmit={handleImportUrl}
          className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5"
        >
          <div className="font-semibold text-zinc-300">Import from HTTPS URL</div>
          <div className="flex gap-1.5">
            <input
              type="url"
              value={importUrl}
              onChange={(e) => setImportUrl(e.target.value)}
              placeholder="https://raw.githubusercontent.com/.../SKILL.md"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-zinc-100"
            />
            <button
              type="submit"
              disabled={busy || !importUrl.trim()}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-800"
            >
              <Download className="h-3.5 w-3.5" />
              Import
            </button>
          </div>
        </form>

        <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5">
          <div className="font-semibold text-zinc-300">Upload .md File</div>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800">
            <Upload className="h-3.5 w-3.5" />
            <span>Choose SKILL.md file</span>
            <input
              type="file"
              accept=".md,.markdown,text/markdown,text/plain"
              onChange={handleUploadFile}
              className="sr-only"
            />
          </label>
        </div>
      </div>

      <form
        onSubmit={handleCreateSkill}
        className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
      >
        <div className="font-semibold tracking-wide text-zinc-300 uppercase">
          Paste or Review Draft SKILL.md
        </div>
        <input
          required
          value={newSlug}
          onChange={(e) => setNewSlug(e.target.value)}
          placeholder="slug-name (e.g. base-snipe-rubric)"
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-zinc-100"
        />
        <textarea
          required
          rows={6}
          value={newMarkdown}
          onChange={(e) => setNewMarkdown(e.target.value)}
          placeholder={'---\nname: My Skill\ndescription: Custom rubric\n---\n\nChecklist...'}
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] text-zinc-200"
        />
        <button
          type="submit"
          disabled={busy || !newSlug.trim() || !newMarkdown.trim()}
          className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-50"
        >
          Save Skill
        </button>
      </form>
    </div>
  );
}
