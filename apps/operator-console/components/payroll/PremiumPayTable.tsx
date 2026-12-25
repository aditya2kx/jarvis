"use client";

import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PremiumPayDrawer } from "@/components/drawers/PremiumPayDrawer";
import { formatCents, formatDate } from "@/lib/format";
import type { PremiumPayRule, PremiumPayRuleStatus } from "@/lib/payroll/premium-pay";

function StatusBadge({ status }: { status: PremiumPayRuleStatus }) {
  switch (status) {
    case "active":
      return <Badge variant="secondary">Active</Badge>;
    case "upcoming":
      return <Badge variant="outline">Upcoming</Badge>;
    case "ended":
      return <Badge variant="outline" className="text-muted-foreground">Ended</Badge>;
    default: {
      const never: never = status;
      return never;
    }
  }
}

export function PremiumPayTable({
  rules,
  today,
  canEdit,
  storeName,
}: {
  rules: PremiumPayRule[];
  today: string;
  canEdit: boolean;
  storeName: string;
}) {
  if (!rules.length) {
    return <p className="text-sm text-muted-foreground">No premium pay rules.</p>;
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Dates</TableHead>
          <TableHead className="text-right">Hourly rate</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Last changed</TableHead>
          {canEdit ? <TableHead className="sr-only">Edit</TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rules.map((r) => (
          <TableRow key={r.ruleId}>
            <TableCell className="whitespace-nowrap">
              {r.label}
              {r.note ? (
                <span className="block max-w-56 truncate text-xs text-muted-foreground">{r.note}</span>
              ) : null}
            </TableCell>
            <TableCell className="whitespace-nowrap tabular-nums">
              {r.startDate === r.endDate
                ? formatDate(r.startDate)
                : `${formatDate(r.startDate)} – ${formatDate(r.endDate)}`}
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatCents(r.rateCents)}</TableCell>
            <TableCell>
              <StatusBadge status={r.status} />
            </TableCell>
            <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
              {r.updatedBy ?? "—"} · {formatDate(r.updatedAt.slice(0, 10))}
              {r.history.length > 1 ? ` · ${r.history.length} versions` : ""}
            </TableCell>
            {canEdit ? (
              <TableCell className="text-right">
                <PremiumPayDrawer today={today} rule={r} storeName={storeName} />
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
