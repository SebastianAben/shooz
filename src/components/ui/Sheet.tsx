"use client";

import { X } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

export interface SheetProps {
  readonly open: boolean;
  readonly title: string;
  /** Left out when the player has to choose: no X, no Escape, no swipe. */
  readonly onClose?: () => void;
  readonly wide?: boolean;
  readonly children: ReactNode;
  readonly subtitle?: string;
  /** Gets the focus on opening, instead of the first control. */
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Sheet({
  open,
  title,
  subtitle,
  onClose,
  wide = false,
  initialFocusRef,
  children,
}: SheetProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const dragStartYRef = useRef<number | null>(null);
  const dragStartTimeRef = useRef<number>(0);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Save/restore focus and trap Tab + Escape while open
  useEffect(() => {
    if (!open) {
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    const panel = panelRef.current;
    const initial = initialFocusRef?.current;
    if (initial) {
      // In a low window the chosen row may be below the fold: scroll to it.
      initial.focus();
    } else if (panel) {
      // Without an X the first control may be a text field, which would open the phone keyboard.
      const first = onCloseRef.current ? panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) : null;
      (first ?? panel).focus({ preventScroll: true });
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!onCloseRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab" && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
          // Radio rows that only the arrow keys reach are not stops for Tab.
        ).filter((element) => element.tabIndex >= 0);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus({ preventScroll: true });
      previousFocusRef.current = null;
    };
  }, [open, initialFocusRef]);

  if (!open) {
    return null;
  }

  const handleDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    dragStartYRef.current = event.clientY;
    dragStartTimeRef.current = performance.now();
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handleDragMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) {
      return;
    }
    const delta = Math.max(0, event.clientY - dragStartYRef.current);
    setDragOffsetY(delta);
  };

  const handleDragEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartYRef.current === null) {
      return;
    }
    const delta = Math.max(0, event.clientY - dragStartYRef.current);
    const elapsed = Math.max(1, performance.now() - dragStartTimeRef.current);
    const velocity = delta / elapsed; // px/ms
    dragStartYRef.current = null;
    setDragOffsetY(0);

    if (delta >= 72 || velocity > 0.11) {
      onClose?.();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[var(--z-sheet)] flex items-end justify-center lg:items-center lg:p-6"
      role="presentation"
    >
      {/* Backdrop */}
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 transition-opacity duration-[220ms]"
        style={{ backgroundColor: "var(--shooz-scrim)" }}
      />

      {/* Sheet / Dialog Surface */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`motion-move notch-panel relative z-10 max-h-[calc(100dvh-env(safe-area-inset-top))] w-full max-w-lg overflow-y-auto overscroll-contain border border-line-strong bg-surface p-4 text-fg focus:outline-none lg:p-5 ${wide ? "lg:max-w-[560px]" : "lg:max-w-md"}`}
        style={{
          paddingBottom: "calc(1rem + env(safe-area-inset-bottom))",
          transform: dragOffsetY > 0 ? `translateY(${dragOffsetY}px)` : undefined,
        }}
      >
        {/* Mobile swipe-down handle */}
        {onClose ? (
          <div
            onPointerDown={handleDragStart}
            onPointerMove={handleDragMove}
            onPointerUp={handleDragEnd}
            onPointerCancel={handleDragEnd}
            className="mb-3 flex cursor-grab justify-center py-1 lg:hidden"
            aria-hidden="true"
          >
            <span className="h-1 w-10 rounded-full bg-line-strong" />
          </div>
        ) : null}

        <div className="mb-3 flex items-start justify-between gap-3 border-b border-line pb-3">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="font-display text-display-1 text-gold uppercase"
            >
              {title}
            </h2>
            {subtitle ? (
              <p className="mt-0.5 text-sm text-fg-secondary">{subtitle}</p>
            ) : null}
          </div>
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="tactile-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control border border-line-strong bg-raised text-fg-secondary hover:bg-overlay hover:text-fg"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {children}
      </div>
    </div>
  );
}
