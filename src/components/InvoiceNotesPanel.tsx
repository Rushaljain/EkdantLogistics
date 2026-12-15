import React, { useState } from 'react';
import { Pencil, Check, X, Plus, MessageSquareText, History } from 'lucide-react';
import type { InvoiceNoteEntry } from '../types/index.ts';
import { getActiveAuthSession, getCurrentOperatorName } from '../utils/authStore.ts';

interface InvoiceNotesPanelProps {
  notes: InvoiceNoteEntry[];
  onChange: (nextNotes: InvoiceNoteEntry[]) => void;
  readOnly?: boolean;
  compact?: boolean;
  testIdPrefix?: string;
}

function formatNoteTimestamp(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

function createNoteEntry(author: string, message: string): InvoiceNoteEntry {
  const nowIso = new Date().toISOString();
  const entropy = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : String(Date.now()).slice(-6);
  return {
    id: `note_${Date.now()}_${entropy}`,
    author,
    message,
    createdAt: nowIso
  };
}

function applyNoteEdit(
  orderedNotes: InvoiceNoteEntry[],
  noteId: string,
  clean: string,
  currentUser: string
): InvoiceNoteEntry[] {
  const nowIso = new Date().toISOString();
  return orderedNotes.map((n) => {
    if (n.id !== noteId) return n;
    if (n.message.trim() === clean) return n;
    const prevHistory = n.history || [];
    return {
      ...n,
      message: clean,
      updatedAt: nowIso,
      history: [
        {
          previousMessage: n.message,
          editedAt: nowIso,
          editedBy: currentUser
        },
        ...prevHistory
      ]
    };
  });
}

export function InvoiceNotesPanel({
  notes,
  onChange,
  readOnly = false,
  compact = false,
  testIdPrefix = ''
}: InvoiceNotesPanelProps): React.JSX.Element {
  const currentUser = getActiveAuthSession()?.displayName || getCurrentOperatorName() || 'Operator';
  const [draftMsg, setDraftMsg] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editDraftMsg, setEditDraftMsg] = useState('');
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Set<string>>(new Set());

  // Always order newest first (latest at top, oldest at bottom)
  const orderedNotes = [...notes].sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || '')
  );

  const handleAddNote = () => {
    const clean = draftMsg.trim();
    if (!clean || readOnly) return;
    const newEntry = createNoteEntry(currentUser, clean);
    onChange([newEntry, ...orderedNotes]);
    setDraftMsg('');
  };

  const handleStartEdit = (note: InvoiceNoteEntry) => {
    setEditingNoteId(note.id);
    setEditDraftMsg(note.message);
  };

  const handleSaveEdit = (noteId: string) => {
    const clean = editDraftMsg.trim();
    if (!clean) return;
    const next = applyNoteEdit(orderedNotes, noteId, clean, currentUser);
    onChange(next);
    setEditingNoteId(null);
    setEditDraftMsg('');
  };

  const toggleHistory = (noteId: string) => {
    setExpandedHistoryIds((prev) => {
      const next = new Set(prev);
      if (next.has(noteId)) next.delete(noteId);
      else next.add(noteId);
      return next;
    });
  };

  return (
    <div
      data-testid={`${testIdPrefix}invoice-notes-panel`}
      className={`rounded-xl border border-divider bg-surface-secondary/50 flex flex-col ${
        compact ? 'p-3 space-y-2' : 'p-3.5 space-y-2.5'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center space-x-1.5 min-w-0">
          <MessageSquareText className="w-3.5 h-3.5 text-brand-primary shrink-0" />
          <span className="text-[11px] font-bold text-content-primary uppercase tracking-wider truncate">
            Invoice Notes
          </span>
          {orderedNotes.length > 0 && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-brand-primary-soft text-brand-primary border border-brand-primary/20">
              {orderedNotes.length}
            </span>
          )}
        </div>
        <span className="text-[10px] text-content-muted truncate">
          Signed in: <strong className="text-content-secondary">{currentUser}</strong>
        </span>
      </div>

      {/* Add New Note Bar */}
      {!readOnly && (
        <div className="flex items-center space-x-1.5">
          <input
            type="text"
            data-testid={`${testIdPrefix}invoice-note-input`}
            value={draftMsg}
            onChange={(e) => setDraftMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                handleAddNote();
              }
            }}
            placeholder={`Add note as ${currentUser}...`}
            className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-surface border border-divider focus:border-brand-primary text-xs text-content-primary outline-none transition-colors"
          />
          <button
            type="button"
            data-testid={`${testIdPrefix}invoice-note-add-btn`}
            disabled={!draftMsg.trim()}
            onClick={handleAddNote}
            className="px-2.5 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover disabled:opacity-45 disabled:cursor-not-allowed text-brand-primary-text text-xs font-semibold inline-flex items-center space-x-1 shrink-0 transition-colors cursor-pointer"
            title="Post note to invoice trail"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add</span>
          </button>
        </div>
      )}

      {/* User Trail List (Latest at top, oldest at bottom) */}
      <div
        data-testid={`${testIdPrefix}invoice-notes-list`}
        className={`space-y-1.5 overflow-y-auto pr-0.5 ${compact ? 'max-h-32' : 'max-h-40'}`}
      >
        {orderedNotes.length === 0 ? (
          <div className="py-2.5 px-3 rounded-lg border border-dashed border-divider bg-surface/60 text-[11px] text-content-muted text-center">
            No notes yet. Entries show newest on top (e.g. {currentUser} - Note).
          </div>
        ) : (
          orderedNotes.map((note) => {
            const isOwnNote =
              (note.author || '').trim().toLowerCase() === currentUser.trim().toLowerCase();
            const isEditingThis = editingNoteId === note.id;
            const hasHistory = Boolean(note.history && note.history.length > 0);
            const showHist = expandedHistoryIds.has(note.id);

            return (
              <div
                key={note.id}
                data-testid={`${testIdPrefix}invoice-note-item`}
                className="px-2.5 py-2 rounded-lg bg-surface border border-divider/80 text-xs space-y-1 shadow-2xs"
              >
                {isEditingThis ? (
                  <div className="flex items-center space-x-1.5">
                    <input
                      type="text"
                      data-testid={`${testIdPrefix}invoice-note-edit-input`}
                      value={editDraftMsg}
                      onChange={(e) => setEditDraftMsg(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleSaveEdit(note.id);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          setEditingNoteId(null);
                        }
                      }}
                      className="flex-1 min-w-0 px-2 py-1 rounded border border-brand-primary bg-surface text-xs text-content-primary outline-none"
                      autoFocus
                    />
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}invoice-note-save-edit-btn`}
                      onClick={() => handleSaveEdit(note.id)}
                      className="p-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                      title="Save edited note (prior version preserved)"
                    >
                      <Check className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingNoteId(null)}
                      className="p-1 rounded border border-divider text-content-muted hover:text-content-primary cursor-pointer"
                      title="Cancel edit"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 leading-snug text-content-primary break-words">
                      <span className="font-bold text-brand-primary">{note.author}</span>
                      <span className="text-content-muted">{' - '}</span>
                      <span>{note.message}</span>
                    </div>

                    <div className="flex items-center space-x-1 shrink-0 pt-0.5">
                      {hasHistory && (
                        <button
                          type="button"
                          onClick={() => toggleHistory(note.id)}
                          className="p-0.5 rounded text-content-muted hover:text-brand-primary cursor-pointer"
                          title={`View ${note.history!.length} prior version(s)`}
                        >
                          <History className="w-3 h-3" />
                        </button>
                      )}
                      {!readOnly && isOwnNote && (
                        <button
                          type="button"
                          data-testid={`${testIdPrefix}invoice-note-edit-btn`}
                          onClick={() => handleStartEdit(note)}
                          className="p-0.5 rounded text-content-muted hover:text-brand-primary cursor-pointer"
                          title="Edit your note (original remains in history)"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between text-[10px] text-content-muted">
                  <span>{formatNoteTimestamp(note.createdAt)}</span>
                  {note.updatedAt && (
                    <span className="italic text-amber-700">
                      (edited {formatNoteTimestamp(note.updatedAt)})
                    </span>
                  )}
                </div>

                {showHist && note.history && note.history.length > 0 && (
                  <div className="mt-1 pt-1 border-t border-divider/60 space-y-0.5 text-[10px] text-content-muted">
                    {note.history.map((h, idx) => (
                      <div key={idx} className="truncate" title={h.previousMessage}>
                        Prev ({formatNoteTimestamp(h.editedAt)}): &ldquo;{h.previousMessage}&rdquo;
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
