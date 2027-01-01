// Questions and approvals: the mapping between Droid's shapes and ACP's.
import type { AskUserRequestParams, AskUserResult, RequestPermissionRequestParams } from '@factory/droid-sdk';
import type { CreateElicitationResponse, ElicitationPropertySchema, ElicitationSchema, PermissionOption } from '@agentclientprotocol/sdk/experimental/v2';

type Question = AskUserRequestParams['questions'][number];

/** The Markdown T3 shows for a question, which it trims. */
export const questionText = (q: Question): string => [q.question, q.context, q.detailedContext].filter(Boolean).join('\n\n').trim();

/**
 * `who` asks; unset for the orchestrator. Nothing is required, so every question can be skipped.
 * `<id>_other` is the free-text answer; T3 folds it into the same question, except when several can be picked.
 */
export function questionForm(questions: readonly Question[], who?: string): ElicitationSchema {
  const properties: Record<string, ElicitationPropertySchema> = {};
  for (const q of questions) {
    const id = `q${q.index}`;
    // T3 shows the title above the question, and nothing else that could say who asks.
    const title = [who, q.topic].filter(Boolean).join(' · ');
    const description = questionText(q);
    if (q.options.length === 0) {
      properties[id] = { type: 'string', title, description };
      continue;
    }
    const options = q.options.map((label, i) => {
      const detail = q.optionDescriptions?.[i];
      return { const: label, title: label, ...(detail ? { description: detail } : {}) };
    });
    properties[id] = q.multiSelect
      ? { type: 'array', title, description, items: { anyOf: options } }
      : { type: 'string', title, description, oneOf: options };
    properties[`${id}_other`] = { type: 'string', title, description: `Anything to add to your answer? You can leave this empty.\n\n> ${q.question.trim().replaceAll('\n', '\n> ')}` };
  }
  return { type: 'object', properties };
}

/**
 * `waits` says that Droid holds its turn for the answer. A dismissal would end that turn, so a user who
 * skips everything then answers in words. A queued question is simply dismissed.
 */
export function questionAnswers(questions: readonly Question[], response: CreateElicitationResponse, waits: boolean): AskUserResult {
  if (response.action !== 'accept') return { cancelled: true, answers: [] };
  const content = ((response as { content?: Record<string, unknown> | null }).content ?? {}) as Record<string, unknown>;
  const answers = questions.map((q) => {
    const picked = [content[`q${q.index}`], content[`q${q.index}_other`]]
      .flat()
      .filter((v): v is string => typeof v === 'string' && v.trim() !== '');
    return { index: q.index, question: q.question, answer: picked.join(', ') };
  });
  if (!waits && answers.every((a) => a.answer === '')) return { cancelled: true, answers: [] };
  return { answers: answers.map((a) => (a.answer === '' ? { ...a, answer: 'No answer given' } : a)) };
}

/**
 * The answers in a message that repeats each question word for word with the answer on the next line, as T3 writes it.
 * Undefined for any other text, and when it is not clear which part answers what.
 */
export function answersIn(questions: readonly Question[], text: string): AskUserResult | undefined {
  const body = `\n\n${text}`;
  const found = Object.entries(questionForm(questions).properties ?? {}).flatMap(([id, { description }]) => {
    const lead = `\n\n${description}\n`;
    const at = body.indexOf(lead);
    // T3 leaves out what was skipped.
    return at < 0 ? [] : [{ id, at, from: at + lead.length, once: at === body.lastIndexOf(lead) }];
  });
  if (found[0]?.at !== 0 || found.some(({ once, at }, i) => !once || (i > 0 && at <= found[i - 1]!.at))) return undefined;
  const content = Object.fromEntries(found.map(({ id, from }, i) => [id, body.slice(from, found[i + 1]?.at).trim()]));
  return Object.values(content).includes('') ? undefined : questionAnswers(questions, { action: 'accept', content }, false);
}

type PermissionValue = RequestPermissionRequestParams['options'][number]['value'];

/**
 * T3 shows its own four buttons and never our names. "Always allow this session" picks the first
 * `allow_always`, or else `allow_once`, so only Droid's choice for the session may be one; SDK 0.12 keeps
 * that choice to itself. The other lasting ones raise the autonomy or save a rule, which no button says.
 */
const KINDS: Record<string, 'allow_once' | 'allow_always' | 'reject_once'> = {
  proceed_once: 'allow_once',
  proceed_for_session: 'allow_always',
  cancel: 'reject_once',
};

export function permissionOptions(options: RequestPermissionRequestParams['options']): PermissionOption[] {
  const mapped = options.flatMap(({ value, label }): PermissionOption[] => {
    const kind = KINDS[value];
    return kind === undefined ? [] : [{ optionId: value, name: label, kind }];
  });
  if (!mapped.some((o) => o.optionId === 'cancel')) mapped.push({ optionId: 'cancel', name: 'Reject', kind: 'reject_once' });
  return mapped;
}

/** Anything but an offered allow option means no. */
export function permissionAnswer(
  options: readonly PermissionOption[],
  outcome: { outcome: string; optionId?: unknown },
): Exclude<PermissionValue, 'proceed_edit'> {
  const chosen = outcome.outcome === 'selected' ? options.find((o) => o.optionId === outcome.optionId) : undefined;
  return (chosen?.optionId ?? 'cancel') as Exclude<PermissionValue, 'proceed_edit'>;
}
