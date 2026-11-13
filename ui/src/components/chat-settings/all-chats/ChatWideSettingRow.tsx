import { useId, type ReactNode } from "react";

/**
 * One of the All chats settings, a row of its group's one surface: its name and what it does at the left, its control
 * at the right (under them when the row is narrow), and anything that belongs to it under both (a preview, a note).
 * The control is given the name's id, so it is named by the words on screen (`aria-labelledby`).
 */
export function ChatWideSettingRow({
  title,
  help,
  control,
  children,
}: {
  title: string;
  help: ReactNode;
  control: (titleId: string) => ReactNode;
  children?: ReactNode;
}) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} data-chat-wide-setting className="min-w-0 px-5 py-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-60">
          <h4 id={titleId} className="text-sm font-medium leading-5 text-foreground">
            {title}
          </h4>
          <p className="mt-0.5 max-w-[30rem] text-xs leading-[18px] text-muted-foreground">{help}</p>
        </div>
        <div data-chat-wide-control className="flex shrink-0 items-center">
          {control(titleId)}
        </div>
      </div>
      {children ? <div className="mt-3">{children}</div> : null}
    </section>
  );
}
