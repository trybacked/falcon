import { skillContent, type SkillContent } from "@/modules/anchor/schema";

/**
 * SYNTHETIC TEST FIXTURE. A bounded follow-up decision used to verify that approved rules are applied
 * deterministically. It is a test environment, not a CRM integration, and no data here is real.
 */
export const FOLLOW_UP_SKILL: SkillContent = skillContent.parse({
  name: "Preparare un follow-up su una proposta",
  purpose: "Decidere se e quando sollecitare un cliente che non ha risposto a una proposta, e preparare la bozza",
  trigger: "Una proposta commerciale inviata è in attesa di risposta",
  inputs: [
    { name: "proposal_sent_at", description: "Data di invio della proposta (AAAA-MM-GG)", required: true },
    { name: "agreed_response_date", description: "Data di risposta concordata con il cliente, se esiste", required: false },
  ],
  steps: [
    { id: "s1", instruction: "Controlla la data di risposta concordata con il cliente", status: "confirmed" },
    { id: "s2", instruction: "Se non bisogna attendere, prepara una bozza di sollecito cortese", status: "confirmed" },
  ],
  rules: [
    {
      id: "r1",
      condition: "Esiste una data di risposta concordata ed è nel futuro",
      decision: "Attendere fino a quella data senza sollecitare",
      status: "confirmed",
      check: { input: "agreed_response_date", operator: "future_date" },
      outcomeCode: "WAIT",
    },
    {
      id: "r2",
      condition: "La data di risposta concordata è già passata",
      decision: "Preparare una bozza di sollecito",
      status: "confirmed",
      check: { input: "agreed_response_date", operator: "past_date" },
      outcomeCode: "SEND",
    },
    {
      id: "r3",
      condition: "Non esiste alcuna data di risposta concordata",
      decision: "Chiedere a una persona se e quando sollecitare",
      status: "confirmed",
      check: { input: "agreed_response_date", operator: "absent" },
      outcomeCode: "ASK_HUMAN",
    },
  ],
  exceptions: [{ id: "x1", text: "Se la data di risposta è ambigua, chiedere a una persona", status: "confirmed" }],
  humanOnlySteps: [{ id: "h1", text: "Approvare e inviare il messaggio esterno finale", status: "confirmed" }],
  expectedOutput: "Una bozza di follow-up oppure la spiegazione del perché attendere",
});

/** The fixture cases only make sense for skills exposing the fixture's inputs. */
export const supportsFollowUpFixture = (content: SkillContent) =>
  ["proposal_sent_at", "agreed_response_date"].every((n) => content.inputs.some((i) => i.name === n));

export interface FixtureCase {
  name: string;
  inputs: Record<string, string>;
  expectedDecision: string;
}

/** "Today" for every fixture case, so results never depend on the real clock. */
export const FIXTURE_AS_OF = "2026-12-14";

export const FOLLOW_UP_CASES: FixtureCase[] = [
  { name: "Data concordata futura → ATTENDERE", inputs: { proposal_sent_at: "2026-12-01", agreed_response_date: "2026-12-20" }, expectedDecision: "WAIT" },
  { name: "Data concordata passata → SOLLECITARE", inputs: { proposal_sent_at: "2026-11-20", agreed_response_date: "2026-12-01" }, expectedDecision: "SEND" },
  { name: "Nessuna data concordata → CHIEDERE A UNA PERSONA", inputs: { proposal_sent_at: "2026-11-20" }, expectedDecision: "ASK_HUMAN" },
  { name: "Dato obbligatorio mancante → INFORMAZIONI NECESSARIE", inputs: { agreed_response_date: "2026-12-20" }, expectedDecision: "NEEDS_INFORMATION" },
];
