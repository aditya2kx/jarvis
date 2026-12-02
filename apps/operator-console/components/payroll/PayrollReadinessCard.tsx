import Link from "next/link";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  LoaderCircleIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type {
  Readiness,
  ReadinessCheck,
  ReadinessLevel,
  ReadinessVerdict,
} from "@/lib/payroll/readiness";
import { cn } from "@/lib/utils";

function LevelIcon({ level, running }: { level: ReadinessLevel; running: boolean }) {
  const cls = "mt-0.5 size-4 shrink-0";
  switch (level) {
    case "ok":
      return <CircleCheckIcon aria-hidden className={cn(cls, "text-emerald-600 dark:text-emerald-400")} />;
    case "bad":
      return <CircleAlertIcon aria-hidden className={cn(cls, "text-amber-600 dark:text-amber-400")} />;
    case "pending":
      return running ? (
        <LoaderCircleIcon aria-hidden className={cn(cls, "animate-spin text-muted-foreground")} />
      ) : (
        <CircleDashedIcon aria-hidden className={cn(cls, "text-muted-foreground")} />
      );
    default: {
      const never: never = level;
      return never;
    }
  }
}

function verdictClass(verdict: ReadinessVerdict): string {
  switch (verdict) {
    case "safe":
      return "border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300";
    case "not_yet":
      return "border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300";
    case "checking":
      return "text-muted-foreground";
    default: {
      const never: never = verdict;
      return never;
    }
  }
}

function CheckRow({
  check,
  running,
  punchesHref,
}: {
  check: ReadinessCheck;
  running: boolean;
  punchesHref: string;
}) {
  return (
    <li className="flex gap-2 py-2 first:pt-0 last:pb-0" data-check={check.id} data-level={check.level}>
      <LevelIcon level={check.level} running={running} />
      <div className="min-w-0">
        <p className="font-medium leading-snug">{check.title}</p>
        <p className="text-xs leading-snug text-muted-foreground">
          {check.detail}
          {check.id === "punches" && check.level !== "ok" ? (
            <>
              {" · "}
              <Link
                href={punchesHref}
                className="text-primary underline-offset-4 hover:underline focus-visible:underline"
              >
                Review punches
              </Link>
            </>
          ) : null}
        </p>
      </div>
    </li>
  );
}

/** "Is it safe to run payroll?" for the selected unpaid period (Issue #579). */
export function PayrollReadinessCard({
  readiness,
  punchesHref,
}: {
  readiness: Readiness;
  punchesHref: string;
}) {
  const running = readiness.verdict === "checking";
  return (
    <Card size="sm" data-testid="payroll-readiness" data-verdict={readiness.verdict}>
      <CardHeader>
        <CardTitle className="text-sm">Ready to run payroll?</CardTitle>
        <CardAction>
          <Badge
            variant="outline"
            className={cn("font-medium", verdictClass(readiness.verdict))}
            role="status"
            aria-live="polite"
          >
            {readiness.label}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {readiness.checks.map((c) => (
            <CheckRow key={c.id} check={c} running={running} punchesHref={punchesHref} />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
