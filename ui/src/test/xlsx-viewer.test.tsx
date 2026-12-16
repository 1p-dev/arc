import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import * as XLSX from "xlsx";
import FileViewer from "@/components/workspace/FileViewer";

function buildMultiSheetXlsxBase64(): string {
  const wb = XLSX.utils.book_new();
  const sheet1 = XLSX.utils.aoa_to_sheet([
    ["Item", "Qty"],
    ["Apples", 12],
  ]);
  const sheet2 = XLSX.utils.aoa_to_sheet([
    ["Region", "Status"],
    ["North", "Ready"],
  ]);
  XLSX.utils.book_append_sheet(wb, sheet1, "Inventory");
  XLSX.utils.book_append_sheet(wb, sheet2, "Summary");
  return XLSX.write(wb, { type: "base64", bookType: "xlsx" }) as string;
}

describe("FileViewer spreadsheet preview (SheetJS)", () => {
  it("renders multi-sheet xlsx workbooks and switches tabs", async () => {
    const content = buildMultiSheetXlsxBase64();
    render(
      <FileViewer
        content={content}
        mimeType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        fileName="report.xlsx"
      />,
    );

    expect(await screen.findByText("Apples")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Summary" }));
    expect(await screen.findByText("North")).toBeInTheDocument();
    expect(screen.getByText("Ready")).toBeInTheDocument();
  });
});
