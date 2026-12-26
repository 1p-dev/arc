import { isOrderedList } from "@platejs/list";
import { useTodoListElement, useTodoListElementState } from "@platejs/list/react";
import type { PlateElementProps } from "platejs/react";

/** What one level of a nested list adds in the read view: Tailwind Typography's list padding and item padding together. */
const LEVEL_INDENT_EM = 2;

function TaskCheckbox({ element }: Pick<PlateElementProps, "element">) {
  const state = useTodoListElementState({ element });
  const { checkboxProps } = useTodoListElement(state);
  return (
    <input
      type="checkbox"
      aria-label="Done"
      contentEditable={false}
      className="mr-1 select-none"
      checked={checkboxProps.checked}
      disabled={state.readOnly}
      onMouseDown={checkboxProps.onMouseDown}
      onChange={(event) => checkboxProps.onCheckedChange(event.target.checked)}
    />
  );
}

/**
 * A list item in the rich Markdown editor, drawn as the read view draws it. Plate holds every item as a block of its own
 * with its level in `indent`, and its own drawing shows neither the level nor a checkbox. The level is drawn here and not
 * by Plate's indent plugin, which would also make Tab indent plain paragraphs, something Markdown cannot save.
 *
 * In a list with checkboxes every item has the style `todo`; only those with `checked` have a box, which stands in
 * place of the bullet; the rest are bullets.
 */
export function ListItemElement({ element, children }: PlateElementProps) {
  const inTaskList = element.listStyleType === "todo";
  const hasBox = Object.hasOwn(element, "checked");
  const List = !inTaskList && isOrderedList(element) ? "ol" : "ul";
  const level = typeof element.indent === "number" ? element.indent : 1;
  return (
    <List
      start={List === "ol" ? (element.listStart as number | undefined) : undefined}
      style={{
        listStyleType: hasBox ? "none" : inTaskList ? "disc" : (element.listStyleType as string),
        margin: 0,
        marginInlineStart: `${(level - 1) * LEVEL_INDENT_EM}em`,
        padding: 0,
        position: "relative",
      }}
    >
      <li>
        {hasBox ? <TaskCheckbox element={element} /> : null}
        {children}
      </li>
    </List>
  );
}
