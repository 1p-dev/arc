/**
 * The readers of a question to the operator that Arc ships to apps beside the org chart, on the same global
 * (`org-chart-entry.tsx`): Live arc draws its question cards with them, so its formatting and its button order are
 * the web UI's own (`QuestionText`, `questionChoices`) and never a copy that drifts. Pure functions over plain values,
 * no React: an app draws what they return with its own elements, as text nodes.
 *
 *   PlayerOneUI.questionText.blocks(context)    // paragraphs and lists, with links (`questionBlocks`)
 *   PlayerOneUI.questionText.inline(question)   // bold, italic, code and line breaks; a link is its words
 *   PlayerOneUI.questionText.plain(question)    // the words alone, for an accessible name
 *   PlayerOneUI.questionChoices.choices(options, recommendation)   // the order: the recommended one first, each once
 *   PlayerOneUI.questionChoices.shown(choices, open)               // the fold: all up to 4, else 3 and a count
 */
import { questionChoices, shownChoices } from "@/lib/question-choices";
import { questionBlocks, questionInline, questionPlain } from "@/lib/question-text";

export const appQuestionText = Object.freeze({ blocks: questionBlocks, inline: questionInline, plain: questionPlain });

export const appQuestionChoices = Object.freeze({ choices: questionChoices, shown: shownChoices });
