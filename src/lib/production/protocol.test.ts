import { describe, expect, it } from "vitest";
import { buildInsole, type Point } from "./insole";
import { inspectPart } from "./inspection";
import { chooseNode, type NodeFacts } from "./nodes";
import { openRecipe, sealRecipe, type Recipe } from "./recipe";
import { NodePublicKeySchema, type FootMeasures, type Machine } from "./schemas";

const foot: FootMeasures = {
  side: "right",
  lengthMm: 262,
  ballWidthMm: 101,
  heelWidthMm: 66,
  archHeightMm: 24,
};
const insole = buildInsole(foot);

describe("inspection", () => {
  // As a camera would see it: turned, shifted, slightly noisy.
  const photo = (outline: readonly Point[], angle: number, scale = 1): Point[] =>
    outline.map(([x, y], i) => {
      const noise = 0.15 * Math.sin(i * 12.9898);
      const [px, py] = [x * scale + noise, y * scale - noise];
      return [
        px * Math.cos(angle) - py * Math.sin(angle) + 80,
        px * Math.sin(angle) + py * Math.cos(angle) - 40,
      ];
    });
  const inspect = (outlineMm: Point[], maxThicknessMm = insole.maxHeightMm) =>
    inspectPart(insole, { outlineMm: outlineMm.map(([x, y]) => [x, y]), maxThicknessMm });

  it.each([0, 0.7, 2.9, -1.6])("accepts a good part lying at %f rad", (angle) => {
    const r = inspect(photo(insole.outline, angle));
    expect(r.verdict).toBe("pass");
    expect(r.maxDeviationMm).toBeLessThan(0.6);
  });
  it("does not depend on where or in which direction the contour starts", () => {
    const o = photo(insole.outline, 1);
    expect(inspect([...o.slice(100), ...o.slice(0, 100)].reverse()).verdict).toBe("pass");
  });
  it("sends a slightly shrunk part to a person and rejects a badly shrunk one", () => {
    expect(inspect(photo(insole.outline, 0.5, 0.985)).verdict).toBe("review");
    expect(inspect(photo(insole.outline, 0.5, 0.95)).verdict).toBe("fail");
  });
  it("rejects the wrong foot", () => {
    expect(inspect(photo(buildInsole({ ...foot, side: "left" }).outline, 0.3)).verdict).toBe(
      "fail",
    );
  });
  it("rejects a broken-off toe and a wrong thickness", () => {
    const cut = photo(
      insole.outline.map(([x, y]) => [x, Math.min(y, 250)] as const),
      0,
    );
    expect(inspect(cut).verdict).toBe("fail");
    expect(inspect(photo(insole.outline, 0), insole.maxHeightMm - 2).verdict).toBe("fail");
  });
});

describe("sealed recipe", () => {
  const recipe: Recipe = {
    jobId: "job-1",
    designHash: "h",
    material: "TPU_95A",
    gcode: "G28\n".repeat(200_000),
    coverDxf: "0\r\nEOF\r\n",
    expected: { lengthMm: 1, widthMm: 1, maxThicknessMm: 1, grams: 1, minutes: 1 },
  };
  const makeKey = async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
      "deriveBits",
    ]);
    const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return { pair, jwk: NodePublicKeySchema.parse({ kty, crv, x, y }) };
  };
  it("opens only for the right workshop, job and unchanged content", async () => {
    const node = await makeKey();
    const other = await makeKey();
    const sealed = await sealRecipe(recipe, "node-1", node.jwk);
    expect(JSON.stringify(sealed)).not.toContain("G28");
    expect(await openRecipe(sealed, "job-1", "node-1", node.pair.privateKey)).toEqual(recipe);
    await expect(openRecipe(sealed, "job-1", "node-1", other.pair.privateKey)).rejects.toThrow();
    await expect(openRecipe(sealed, "job-2", "node-1", node.pair.privateKey)).rejects.toThrow();
    await expect(openRecipe(sealed, "job-1", "node-2", node.pair.privateKey)).rejects.toThrow();
    const flipped = (sealed.data[50] === "A" ? "B" : "A") + sealed.data.slice(51);
    const changed = { ...sealed, data: sealed.data.slice(0, 50) + flipped };
    await expect(openRecipe(changed, "job-1", "node-1", node.pair.privateKey)).rejects.toThrow();
  });
  it("refuses a private key sent by mistake", async () => {
    const node = await makeKey();
    expect(NodePublicKeySchema.safeParse({ ...node.jwk, d: node.jwk.x }).success).toBe(false);
  });
});

describe("choice of workshop", () => {
  const now = new Date("2026-12-29T12:00:00Z");
  const machine: Machine = {
    bedXMm: 300,
    bedYMm: 300,
    maxZMm: 300,
    nozzleMm: 0.6,
    maxNozzleTempC: 260,
    maxBedTempC: 100,
    materials: ["TPU_95A"],
  };
  const node = (id: string, over: Partial<NodeFacts> = {}): NodeFacts => ({
    id,
    country: "UA",
    city: "Київ",
    machine,
    isActive: true,
    hasKey: true,
    lastSeenAt: "2026-12-29T11:55:00Z",
    openJobs: 0,
    ...over,
  });
  const choose = (
    nodes: NodeFacts[],
    to = { country: "UA" as string | null, city: "м. Львів" as string | null },
  ) => chooseNode(nodes, insole, "TPU_95A", to, now);

  it("prefers a free workshop in the buyer's city", () => {
    expect(choose([node("a"), node("b", { city: "Львів" })])).toMatchObject({
      nodeId: "b",
      proximity: "same_city",
    });
    expect(choose([node("a"), node("b", { city: "Львів", openJobs: 2 })])).toMatchObject({
      nodeId: "a",
    });
    expect(
      choose([node("a"), node("b", { city: "Львів" })], { country: null, city: null }),
    ).toMatchObject({
      nodeId: "a",
      proximity: "unknown",
    });
  });
  it("explains why nobody can do it", () => {
    expect(choose([])).toEqual({ status: "none", reason: "no_nodes" });
    expect(choose([node("a", { isActive: false })])).toEqual({
      status: "none",
      reason: "no_nodes",
    });
    expect(choose([node("a", { machine: { ...machine, bedXMm: 220, bedYMm: 220 } })])).toEqual({
      status: "none",
      reason: "none_capable",
    });
    expect(
      choose([node("a", { lastSeenAt: "2026-12-29T11:00:00Z" }), node("b", { hasKey: false })]),
    ).toEqual({
      status: "none",
      reason: "none_online",
    });
  });
});
