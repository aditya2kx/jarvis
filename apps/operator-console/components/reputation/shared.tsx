import type { ReactNode } from "react";

/** Rows shown before "Show more", so the next section stays a short scroll away. */
export const FIRST = 5;

export const Quiet = ({ children }: { children: string }) => <p className="text-sm text-muted-foreground">{children}</p>;

export function Heading({ children, note }: { children: ReactNode; note?: string }) {
  return (
    <div>
      <h3 className="text-sm font-semibold">{children}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}
