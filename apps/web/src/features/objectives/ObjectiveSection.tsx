import type { ReactNode } from "react";

type ObjectiveSectionProps = {
  title: string;
  /** The part's size against its limit, such as `1.2 of 32 KB`. */
  size?: string;
  /** Beside the title, such as the part's filter or its add button. */
  actions?: ReactNode;
  children: ReactNode;
};

/** One part of an objective's page: its name, its size against its limit, and its content. */
export function ObjectiveSection({ title, size, actions, children }: ObjectiveSectionProps) {
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <h2 className="type-h2">{title}</h2>
        {size ? <span className="font-mono text-xs text-muted">{size}</span> : null}
        <span className="flex-1" />
        {actions}
      </div>
      {children}
    </section>
  );
}
