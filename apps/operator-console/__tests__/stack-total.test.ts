import { expect, it } from "vitest";
import { stackTotal, topPart } from "@/components/charts/BarChartCard";

const a = { key: "a", label: "A" };
const b = { key: "b", label: "B" };

it("adds up a stack, but not bars standing side by side", () => {
  expect(stackTotal({ a: 2, b: 3 }, [a, b], true)).toBe(5);
  expect(stackTotal({ a: 2, b: 3 }, [a, b], false)).toBeNull();
  expect(stackTotal({ a: 2, b: 3 }, [{ ...a, stackId: "x" }, { ...b, stackId: "y" }], true)).toBeNull();
});

it("is left out when only one part has a number", () => {
  expect(stackTotal({ a: 2, b: null }, [a, b], true)).toBeNull();
  expect(stackTotal({ a: 2, b: 3 }, [a], true)).toBeNull();
});

it("writes the total on the top part that has something in it", () => {
  expect(topPart({ a: 2, b: 3 }, [a, b])).toBe("b");
  expect(topPart({ a: 2, b: 0 }, [a, b])).toBe("a");
});
