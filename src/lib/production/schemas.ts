import { z } from "zod";

/** Foot measurements in millimetres. Ranges cover children's to very large adult feet. */
export const FootMeasuresSchema = z
  .object({
    side: z.enum(["left", "right"]),
    lengthMm: z.number().min(120).max(330),
    ballWidthMm: z.number().min(50).max(130),
    heelWidthMm: z.number().min(30).max(95),
    archHeightMm: z.number().min(0).max(45),
  })
  .strict()
  .superRefine((m, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (m.heelWidthMm >= m.ballWidthMm) issue("heelWidthMm", "heel_must_be_narrower_than_ball");
    // A swapped or mistyped value shows up as an impossible proportion.
    const ratio = m.ballWidthMm / m.lengthMm;
    if (ratio < 0.28 || ratio > 0.52) issue("ballWidthMm", "implausible_width_for_length");
    if (m.heelWidthMm < m.ballWidthMm * 0.5) issue("heelWidthMm", "implausible_heel_for_ball");
  });
export type FootMeasures = z.infer<typeof FootMeasuresSchema>;

export const MATERIALS = {
  TPU_95A: {
    label: "TPU 95A",
    nozzleTempC: 225,
    bedTempC: 45,
    minNozzleTempC: 205,
    maxNozzleTempC: 245,
    maxFlowMm3PerS: 4,
    densityGPerCm3: 1.21,
  },
} as const;
export type MaterialId = keyof typeof MATERIALS;
export const MaterialSchema = z.enum(["TPU_95A"]);

export const MachineSchema = z
  .object({
    bedXMm: z.number().min(100).max(1000),
    bedYMm: z.number().min(100).max(1000),
    maxZMm: z.number().min(50).max(1000),
    nozzleMm: z.union([z.literal(0.4), z.literal(0.6), z.literal(0.8)]),
    maxNozzleTempC: z.number().min(180).max(500),
    maxBedTempC: z.number().min(0).max(150),
    materials: z.array(MaterialSchema).min(1),
  })
  .strict();
export type Machine = z.infer<typeof MachineSchema>;

const Coordinate = z.number().finite().min(-2000).max(2000);

/** What the workshop's camera measured, already converted from pixels to millimetres. */
export const InspectionReportSchema = z
  .object({
    outlineMm: z
      .array(z.tuple([Coordinate, Coordinate]))
      .min(40)
      .max(5000),
    maxThicknessMm: z.number().min(0).max(100),
  })
  .strict();
export type InspectionReport = z.infer<typeof InspectionReportSchema>;

export const NodeEventSchema = z.discriminatedUnion("type", [
  // A person at the machine confirms that the bed is clear and the material is loaded.
  z.object({ type: z.literal("started"), operatorConfirmed: z.literal(true) }).strict(),
  z.object({ type: z.literal("failed"), reason: z.string().trim().min(1).max(500) }).strict(),
  z.object({ type: z.literal("inspection"), report: InspectionReportSchema }).strict(),
]);

/** P-256 public key. A private key ("d") is rejected by strict(). */
export const NodePublicKeySchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  .strict();
export type NodePublicKey = z.infer<typeof NodePublicKeySchema>;
