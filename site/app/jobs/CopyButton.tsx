"use client";

import { useState, type ReactNode } from "react";
import { trackJobsCopyClicked } from "../../lib/jobs-analytics.mjs";

type CopyKind = "prompt" | "command" | "mcp";

function trackCopyKind(copyKind: CopyKind | undefined) {
  switch (copyKind) {
    case "prompt":
    case "command":
    case "mcp":
      trackJobsCopyClicked(copyKind);
      return;
    case undefined:
      return;
    default: {
      const exhaustive: never = copyKind;
      void exhaustive;
    }
  }
}

/**
 * Clipboard button. `copiedLabel` replaces the label for 1.6 s after a copy; the
 * optional `copiedNote` is announced politely (and shown where the caller styles it).
 */
export function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied",
  className,
  icon,
  ariaLabel,
  noteClassName,
  copiedNote,
  copyKind,
}: {
  value: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  icon?: ReactNode;
  ariaLabel?: string;
  noteClassName?: string;
  copiedNote?: string;
  copyKind?: CopyKind;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <>
      <button
        type="button"
        className={className}
        aria-label={ariaLabel}
        data-copied={copied ? "true" : undefined}
        onClick={() => {
          // Capture on click, before clipboard I/O, so a blocked or slow write
          // cannot drop jobs_copy_clicked.
          trackCopyKind(copyKind);
          try {
            void navigator.clipboard.writeText(value).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }).catch(() => {
              /* clipboard blocked: the prompt stays readable in "Preview the prompt" */
            });
          } catch {
            /* clipboard missing: the prompt stays readable in "Preview the prompt" */
          }
        }}
      >
        {icon}
        {ariaLabel ? null : copied ? copiedLabel : label}
      </button>
      {copiedNote ? (
        <span className={noteClassName} role="status" aria-live="polite">
          {copied ? copiedNote : ""}
        </span>
      ) : null}
    </>
  );
}
