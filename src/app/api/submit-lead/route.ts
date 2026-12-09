import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { calculatorInputSchema } from "@/lib/validation";
import { processLead } from "@/lib/engine";
import { buildCrmPayload, sendToCrm } from "@/lib/crm";
import { sendCapiLead } from "@/lib/metaCapi";
import type { CalculatorInput } from "@/types/calculator";
import {
  isValidVerificationToken,
  isVerificationEnabled,
  normalizePhone,
} from "@/lib/phoneVerification";

export const runtime = "nodejs";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Corps de requête invalide." },
      { status: 400 }
    );
  }

  const parsed = calculatorInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Il manque quelques informations avant de pouvoir générer ton résultat.",
        issues: parsed.error.flatten().fieldErrors,
      },
      { status: 422 }
    );
  }

  const input = parsed.data as CalculatorInput;

  // Numéro normalisé (+1XXXXXXXXXX) — refuse les faux numéros évidents.
  const phoneE164 = normalizePhone(input.phone);
  if (!phoneE164) {
    return NextResponse.json(
      { success: false, error: "Ce numéro ne semble pas valide. Entre un numéro à 10 chiffres." },
      { status: 422 }
    );
  }
  input.phone = phoneE164;

  // Vérification SMS obligatoire dès que Twilio est configuré.
  const verificationRequired = isVerificationEnabled();
  const verificationToken = (body as { verificationToken?: unknown }).verificationToken;
  if (verificationRequired && !isValidVerificationToken(verificationToken, phoneE164)) {
    return NextResponse.json(
      { success: false, error: "Confirme ton numéro avec le code reçu par texto.", needsVerification: true },
      { status: 403 }
    );
  }

  const leadId = randomUUID();

  try {
    const result = processLead(input);

    // Tous les niveaux (A à D) sont envoyés au CRM — même un dossier non
    // qualifié (D) entre dans une séquence de nurture plutôt qu'un appel.
    const crmPayload = buildCrmPayload(input, result);
    if (verificationRequired) crmPayload.tags.push("Téléphone vérifié");
    const meta = ((body as { meta?: Record<string, unknown> }).meta ?? {}) as {
      fbp?: string;
      fbc?: string;
      sourceUrl?: string;
    };
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

    // CRM et Meta CAPI en parallèle. event_id = leadId, le même que le
    // pixel navigateur utilise sur la page résultat → pas de doublon.
    const [crm] = await Promise.all([
      sendToCrm(crmPayload),
      sendCapiLead({
        eventId: leadId,
        email: input.email,
        phone: input.phone,
        firstName: input.firstName,
        fbp: str(meta.fbp),
        fbc: str(meta.fbc),
        clientIp: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined,
        userAgent: request.headers.get("user-agent") || undefined,
        sourceUrl: str(meta.sourceUrl),
        customData: {
          content_name: "Combien puis-je aller chercher",
          lead_tier: result.tier,
        },
      }),
    ]);
    if (!crm.ok) {
      console.error(crm.error);
    }

    return NextResponse.json({
      success: true,
      leadId,
      resultUrl: `/results/${leadId}`,
      result,
      firstName: input.firstName,
    });
  } catch (e) {
    console.error("LEAD_PROCESSING_FAILED", e);
    return NextResponse.json(
      { success: false, error: "Une erreur est survenue. Réessaie dans un instant." },
      { status: 500 }
    );
  }
}
