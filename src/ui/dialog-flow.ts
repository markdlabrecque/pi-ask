import type {
	ExtensionContext,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
} from "@earendil-works/pi-coding-agent";
import {
	emptyAnswer,
	isAnswerEmpty,
	isOptionSelected,
	saveCustomText,
	setCustomSelected,
	setSingleSelection,
	toggleSelection,
} from "../state/answers.ts";
import { toAskResult } from "../state/result.ts";
import { getRenderableOptions } from "../state/selectors.ts";
import type {
	AskDisplayOption,
	AskQuestion,
	AskResult,
	AskState,
	AskStateAnswer,
} from "../types.ts";

export type AskDialogUi = Pick<ExtensionUIContext, "select" | "input">;
type DialogCapableContext = Pick<ExtensionContext, "hasUI"> & {
	ui?: Partial<AskDialogUi>;
};

export const DIALOG_DONE_LABEL = "Done";
export const DIALOG_CHECKED_MARK = "✓";
export const DIALOG_UNCHECKED_MARK = "☐";
const MULTI_HINT = "Pick options to toggle them, then pick Done.";
const CUSTOM_PLACEHOLDER = "Type your answer";

type DialogChoice =
	| { kind: "option"; option: AskDisplayOption; index: number }
	| { kind: "done" };

interface DialogEntry {
	choice: DialogChoice;
	label: string;
}

interface QuestionOutcome {
	answer: AskStateAnswer;
	cancelled: boolean;
}

interface DialogContext {
	opts: ExtensionUIDialogOptions;
	question: AskQuestion;
	questionIndex: number;
	state: AskState;
	ui: AskDialogUi;
}

/**
 * True when Pi's standard dialogs are usable (e.g. RPC mode). Callers use
 * this only after ruling out the TUI form, which needs `ctx.ui.custom()`.
 */
export function canUseDialogFlow(
	ctx: DialogCapableContext
): ctx is DialogCapableContext & { ui: AskDialogUi } {
	return (
		ctx.hasUI === true &&
		typeof ctx.ui?.select === "function" &&
		typeof ctx.ui?.input === "function"
	);
}

/**
 * Runs an ask flow through Pi's standard dialogs (`select` / `input`) for
 * modes such as RPC where `ctx.ui.custom()` is unavailable. Questions are
 * asked one after another and the result matches the TUI result shape.
 */
export async function runDialogAskFlow(
	ui: AskDialogUi,
	initialState: AskState,
	options: { signal?: AbortSignal } = {}
): Promise<AskResult> {
	const opts: ExtensionUIDialogOptions = options.signal
		? { signal: options.signal }
		: {};
	let state = initialState;
	for (const [questionIndex, question] of state.questions.entries()) {
		const context = { opts, question, questionIndex, state, ui };
		const outcome =
			question.type === "multi"
				? await askMultiQuestion(context)
				: await askSingleQuestion(context);
		state = withAnswer(state, question.id, outcome.answer);
		if (outcome.cancelled) {
			return toAskResult({ ...state, cancelled: true, completed: true });
		}
	}
	return toAskResult({ ...state, completed: true, mode: "submit" });
}

export function formatDialogTitle(
	state: AskState,
	questionIndex: number
): string {
	const question = state.questions[questionIndex];
	if (!question) {
		return "";
	}
	const counter =
		state.questions.length > 1
			? ` (${questionIndex + 1}/${state.questions.length})`
			: "";
	const lines = [`${question.label}${counter}: ${question.prompt}`];
	if (state.title) {
		lines.unshift(state.title);
	}
	for (const [index, option] of question.options.entries()) {
		if (question.type === "preview" && option.preview) {
			lines.push("", `${index + 1}. ${option.label}:`, option.preview);
		}
	}
	if (question.type === "multi") {
		lines.push("", MULTI_HINT);
	}
	return lines.join("\n");
}

export function formatDialogOptionLabel(
	option: AskDisplayOption,
	index: number,
	answer?: AskStateAnswer
): string {
	let label = `${index + 1}. ${option.label}`;
	if (option.isCustomOption && answer?.customSelected && answer.customText) {
		label += `: ${answer.customText}`;
	}
	if (option.recommended) {
		label += " (recommended)";
	}
	if (option.description) {
		label += ` — ${option.description}`;
	}
	return label;
}

async function askSingleQuestion(
	context: DialogContext
): Promise<QuestionOutcome> {
	const cancelled = { answer: emptyAnswer(), cancelled: true };
	const entries = getRenderableOptions(context.question).map(
		(option, index) => ({
			label: formatDialogOptionLabel(option, index),
			choice: { kind: "option", option, index } as const,
		})
	);
	for (;;) {
		const choice = await pickEntry(context, entries);
		if (choice?.kind !== "option") {
			return cancelled;
		}
		if (!choice.option.isCustomOption) {
			return {
				answer: setSingleSelection(emptyAnswer(), choice.option, choice.index),
				cancelled: false,
			};
		}
		const text = await askCustomText(context);
		if (text === undefined) {
			return cancelled;
		}
		if (text.trim()) {
			return {
				answer: saveCustomText(emptyAnswer(), text, "single"),
				cancelled: false,
			};
		}
	}
}

async function askMultiQuestion(
	context: DialogContext
): Promise<QuestionOutcome> {
	let answer = emptyAnswer();
	for (;;) {
		const choice = await pickEntry(context, buildMultiEntries(context, answer));
		if (!choice) {
			return { answer, cancelled: true };
		}
		if (choice.kind === "done") {
			return { answer, cancelled: false };
		}
		const next = await toggleMultiChoice(context, answer, choice);
		if (!next) {
			return { answer, cancelled: true };
		}
		answer = next;
	}
}

function buildMultiEntries(
	context: DialogContext,
	answer: AskStateAnswer
): DialogEntry[] {
	const entries: DialogEntry[] = getRenderableOptions(context.question).map(
		(option, index) => {
			const selected = option.isCustomOption
				? !!answer.customSelected
				: isOptionSelected(answer, option.value);
			const mark = selected ? DIALOG_CHECKED_MARK : DIALOG_UNCHECKED_MARK;
			return {
				label: `${mark} ${formatDialogOptionLabel(option, index, answer)}`,
				choice: { kind: "option", option, index },
			};
		}
	);
	entries.push({ label: DIALOG_DONE_LABEL, choice: { kind: "done" } });
	return entries;
}

async function toggleMultiChoice(
	context: DialogContext,
	answer: AskStateAnswer,
	choice: Extract<DialogChoice, { kind: "option" }>
): Promise<AskStateAnswer | undefined> {
	if (!choice.option.isCustomOption) {
		return toggleSelection(answer, choice.option, choice.index);
	}
	if (answer.customSelected) {
		return setCustomSelected(answer, false);
	}
	const text = await askCustomText(context);
	if (text === undefined) {
		return;
	}
	return saveCustomText(answer, text, "multi");
}

async function pickEntry(
	context: DialogContext,
	entries: DialogEntry[]
): Promise<DialogChoice | undefined> {
	const picked = await context.ui.select(
		formatDialogTitle(context.state, context.questionIndex),
		entries.map((entry) => entry.label),
		context.opts
	);
	return entries.find((entry) => entry.label === picked)?.choice;
}

function askCustomText(context: DialogContext): Promise<string | undefined> {
	const { question } = context;
	return context.ui.input(
		`${question.label}: ${question.prompt}`,
		CUSTOM_PLACEHOLDER,
		context.opts
	);
}

function withAnswer(
	state: AskState,
	questionId: string,
	answer: AskStateAnswer
): AskState {
	const answers = { ...state.answers };
	if (isAnswerEmpty(answer)) {
		delete answers[questionId];
	} else {
		answers[questionId] = answer;
	}
	return { ...state, answers };
}
