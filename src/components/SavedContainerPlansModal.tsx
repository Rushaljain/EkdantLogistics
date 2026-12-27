import React, { useEffect } from 'react';
import {
  FolderOpen,
  X,
  Trash2,
  CheckCircle2,
  Clock,
  Boxes
} from 'lucide-react';
import type { SavedContainerPlan } from '../utils/containerPlanHelpers.ts';

interface SavedContainerPlansModalProps {
  isOpen: boolean;
  onClose: () => void;
  plans: SavedContainerPlan[];
  activePlanId: string | null;
  onSelectPlan: (plan: SavedContainerPlan) => void;
  onDeletePlan: (planId: string) => void;
}

export function SavedContainerPlansModal({
  isOpen,
  onClose,
  plans,
  activePlanId,
  onSelectPlan,
  onDeletePlan
}: SavedContainerPlansModalProps): React.JSX.Element | null {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4" data-testid="saved-container-plans-modal">
      <div className="bg-surface border border-divider rounded-2xl max-w-xl w-full shadow-2xl overflow-hidden flex flex-col max-h-[80vh]">
        <div className="px-5 py-4 border-b border-divider flex items-center justify-between bg-surface-secondary/40">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-xl bg-brand-primary-soft text-brand-primary flex items-center justify-center shrink-0">
              <FolderOpen className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-content-primary">Saved Container Plans</h3>
              <p className="text-[11px] text-content-secondary">
                Resume any paused multi-container draft, add new Ready invoices, and dispatch at your pace.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-content-muted hover:text-content-primary hover:bg-surface-secondary cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-app/40">
          {plans.length === 0 ? (
            <div className="p-10 text-center border border-dashed border-divider rounded-2xl bg-surface space-y-2">
              <Boxes className="w-8 h-8 text-content-muted mx-auto" />
              <p className="text-xs font-semibold text-content-primary">No saved container plans yet</p>
              <p className="text-[11px] text-content-secondary">
                Arrange your pallets and click <strong>Save</strong> at the bottom to store a container plan you can resume anytime.
              </p>
            </div>
          ) : (
            plans.map((plan) => {
              const isCurrent = plan.id === activePlanId;
              const allReady = plan.containerCount > 0 && plan.readyContainerCount === plan.containerCount;
              return (
                <div
                  key={plan.id}
                  data-testid={`saved-plan-card-${plan.id}`}
                  className={`p-3.5 rounded-xl border bg-surface flex items-center justify-between gap-3 transition-all ${
                    isCurrent ? 'border-brand-primary ring-1 ring-brand-primary/20' : 'border-divider hover:border-brand-primary/40'
                  }`}
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center space-x-2 flex-wrap gap-y-1">
                      <span className="text-xs font-bold text-content-primary truncate">
                        {plan.title}
                      </span>
                      {isCurrent && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-brand-primary-soft text-brand-primary border border-brand-primary/25">
                          Active
                        </span>
                      )}
                      {allReady ? (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>All {plan.containerCount} Ready</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                          <Clock className="w-3 h-3" />
                          <span>{plan.readyContainerCount}/{plan.containerCount} Ready (Draft)</span>
                        </span>
                      )}
                    </div>

                    <div className="text-[11px] text-content-secondary">
                      {plan.customer || 'No consignee'} &bull;{' '}
                      {plan.shipmentJson?.pallets?.length
                        ? `${plan.totalAllocatedPallets}/${plan.shipmentJson.pallets.length} pallets assigned`
                        : `${plan.totalAllocatedPallets} pallets`}{' '}
                      &bull; Updated{' '}
                      {new Date(plan.updatedAt).toLocaleString(undefined, {
                        day: '2-digit',
                        month: 'short',
                        hour: '2-digit',
                        minute: '2-digit'
                      })}
                    </div>
                  </div>

                  <div className="flex items-center space-x-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onSelectPlan(plan)}
                      className="px-3 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-primary-hover text-brand-primary-text text-xs font-bold shadow-xs cursor-pointer"
                    >
                      {isCurrent ? 'Reload' : 'Open Plan'}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeletePlan(plan.id)}
                      className="p-1.5 rounded-lg text-content-muted hover:text-state-error hover:bg-surface-secondary cursor-pointer"
                      title="Delete Saved Plan"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="px-5 py-3 border-t border-divider bg-surface flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl border border-divider bg-surface-secondary/70 hover:bg-surface-secondary text-xs font-semibold text-content-primary cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
