import { useState } from "react";
import { cn } from "@/lib/utils";
import type { Post } from "@/lib/reputation/data";

export const n = (v: number) => v.toLocaleString("en-US");
export const day = (iso: string, o: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" }) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", o);

/** Local filter with the look of FilterPills, for choices that do not change the page's data. */
export function Pills<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex max-w-full items-center gap-1 overflow-x-auto rounded-md bg-secondary p-0.5">
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}
          className={cn("shrink-0 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-9 max-md:px-3.5 max-md:text-sm",
            o.value === value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The post's picture, or its type in a box when there is none. */
export function Thumb({ post, label, className }: { post: Post; label: string; className?: string }) {
  const [missing, setMissing] = useState(false);
  // It can fail before React listens for errors, so look once when it is attached too.
  const check = (img: HTMLImageElement | null) => { if (img?.complete && !img.naturalWidth) setMissing(true); };
  // eslint-disable-next-line @next/next/no-img-element -- small, already sized, behind sign-in
  if (!missing) return <img ref={check} src={`/api/reputation/picture/${post.id}`} alt="" loading="lazy" onError={() => setMissing(true)} className={cn("shrink-0 rounded-lg bg-muted object-cover", className)} />;
  return <span aria-hidden className={cn("flex shrink-0 items-center justify-center rounded-lg bg-muted text-[11px] font-medium text-muted-foreground", className)}>{label}</span>;
}
