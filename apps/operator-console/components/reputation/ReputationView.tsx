"use client";

import { useEffect } from "react";
import { CollapsibleSection } from "@/components/shell/CollapsibleSection";
import type { DateWindow, Grain } from "@/lib/filters/range";
import type { Reputation } from "@/lib/reputation/data";
import { InstagramSection } from "./InstagramSection";
import { n } from "./parts";
import { ReviewsSection } from "./ReviewsSection";

export function ReputationView({ data, reviews, instagram, ...filters }: { data: Reputation; reviews: boolean; instagram: boolean; win: DateWindow; grain: Grain; today: string }) {
  // The page streams in after the browser has looked for the link's section, so go to it once it is here.
  useEffect(() => {
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }, []);
  const rating = data.rating != null && data.total != null ? `${data.rating.toFixed(1)} ★ · ${n(data.total)} in total` : undefined;
  return (
    <>
      {reviews ? (
        <div id="reviews" className="scroll-mt-4">
          <CollapsibleSection id="reputation-reviews" title="Google reviews" meta={rating}><ReviewsSection data={data} {...filters} /></CollapsibleSection>
        </div>
      ) : null}
      {instagram ? (
        <div id="instagram" className="scroll-mt-4">
          <CollapsibleSection id="reputation-instagram" title="Instagram"><InstagramSection data={data} {...filters} /></CollapsibleSection>
        </div>
      ) : null}
    </>
  );
}
