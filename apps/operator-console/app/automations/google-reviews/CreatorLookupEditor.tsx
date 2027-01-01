"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useConsoleAction } from "@/lib/actions/useConsoleAction";
import { LOOKUP_FIELDS, lookupDraft, lookupValues, type LookupValues } from "@/lib/automations/reviewPosts";
import { saveCreatorLookupAction } from "./actions";

interface Props {
  name: string;
  common: LookupValues;
  own: Partial<LookupValues>;
  /** False for someone limited to some stores: the shared numbers are then only shown. */
  canShare: boolean;
}

export function CreatorLookupEditor({ name, common, own, canShare }: Props) {
  const { run, isPending, stage, error } = useConsoleAction();
  const [shared, setShared] = useState(() => lookupDraft(common));
  const [mine, setMine] = useState(() => lookupDraft(own));
  const sharedChanged = JSON.stringify(shared) !== JSON.stringify(lookupDraft(common));
  const mineChanged = JSON.stringify(mine) !== JSON.stringify(lookupDraft(own));
  const sharedValues = lookupValues(shared);
  const mineValues = lookupValues(mine);
  const complete = sharedValues !== null && LOOKUP_FIELDS.every((f) => sharedValues[f.key] !== undefined);
  const valid = complete && mineValues !== null;
  const save = () => {
    if (!valid) return;
    void run(() => saveCreatorLookupAction({ common: sharedChanged ? (sharedValues as LookupValues) : undefined, own: mineChanged ? mineValues : undefined }));
  };
  return (
    <Card data-testid="creator-lookup">
      <CardHeader>
        <CardTitle className="text-base">Creators marketing announces</CardTitle>
        <p className="text-sm text-muted-foreground">
          When marketing writes in a store&apos;s Slack channel that a creator is coming, their Instagram page is checked after the visit until
          both a story and a post are found.
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid max-w-xl grid-cols-[minmax(0,1fr)_5.5rem_5.5rem] items-center gap-x-3 gap-y-2 text-sm">
          <span />
          <span className="text-xs font-medium text-muted-foreground">All stores</span>
          <span className="text-xs font-medium text-muted-foreground">{name} only</span>
          {LOOKUP_FIELDS.map(({ key, label, max }) => (
            <div key={key} className="contents">
              <span className="font-medium">{label}</span>
              <Input
                type="number"
                min={1}
                max={max}
                step={1}
                className="min-h-11"
                aria-label={`${label}, all stores`}
                disabled={!canShare}
                value={shared[key]}
                onChange={(e) => setShared((d) => ({ ...d, [key]: e.target.value }))}
              />
              <Input
                type="number"
                min={1}
                max={max}
                step={1}
                className="min-h-11"
                aria-label={`${label}, ${name} only`}
                placeholder={shared[key]}
                value={mine[key]}
                onChange={(e) => setMine((d) => ({ ...d, [key]: e.target.value }))}
              />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" className="min-h-11" disabled={isPending || !valid || !(sharedChanged || mineChanged)} onClick={save}>
            Save
          </Button>
          {!valid ? (
            <p className="text-sm text-destructive">Use whole numbers: up to 30 days to look, up to 7 between checks.</p>
          ) : (
            (stage || error) && <p className={`text-sm ${error ? "text-destructive" : "text-muted-foreground"}`}>{error ?? stage}</p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {`Leave ${name} empty to follow all stores. A story is gone after a day, so checking less than daily can miss one. The newest visits go first when the month's Instagram reading budget runs low.`}
        </p>
      </CardContent>
    </Card>
  );
}
