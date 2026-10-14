#!/usr/bin/env python3

import json
import sys
from pathlib import Path

from reportlab.lib.colors import HexColor
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas


target = Path(sys.argv[1]).resolve()
target.mkdir(parents=True, exist_ok=True)
width, height = A4

source = canvas.Canvas(str(target / "source.pdf"), pagesize=A4)
source.setTitle("Player One PDF toolchain smoke test")
source.setAuthor("Player One")
source.setFillColor(HexColor("#183B4E"))
source.setFont("Helvetica-Bold", 28)
source.drawString(54, height - 82, "PDF release gate")
source.setFillColor(HexColor("#46545E"))
source.setFont("Helvetica", 13)
source.drawString(54, height - 120, "A deterministic two-page fixture for validation, rendering and transformation.")
source.setStrokeColor(HexColor("#D1603D"))
source.setLineWidth(4)
source.line(54, height - 145, width - 54, height - 145)
source.showPage()
source.setFillColor(HexColor("#183B4E"))
source.setFont("Helvetica-Bold", 24)
source.drawString(54, height - 82, "Second page")
source.setFillColor(HexColor("#46545E"))
source.setFont("Helvetica", 13)
source.drawString(54, height - 120, "Page order and multi-page rendering must survive every operation.")
source.save()

form = canvas.Canvas(str(target / "form.pdf"), pagesize=A4)
form.setTitle("Player One form smoke test")
form.setFont("Helvetica-Bold", 22)
form.setFillColor(HexColor("#183B4E"))
form.drawString(54, height - 78, "Customer details")
form.setFont("Helvetica", 12)
form.setFillColor(HexColor("#46545E"))
form.drawString(54, height - 128, "Customer name")
form.acroForm.textfield(
    name="customer_name",
    tooltip="Customer name",
    x=54,
    y=height - 178,
    width=320,
    height=30,
    borderStyle="underlined",
    borderColor=HexColor("#183B4E"),
    textColor=HexColor("#18252E"),
    forceBorder=True,
)
form.save()

overlay = canvas.Canvas(str(target / "overlay.pdf"), pagesize=A4)
overlay.saveState()
overlay.setFillAlpha(0.16)
overlay.setFillColor(HexColor("#D1603D"))
overlay.translate(width / 2, height / 2)
overlay.rotate(35)
overlay.setFont("Helvetica-Bold", 54)
overlay.drawCentredString(0, 0, "REVIEW COPY")
overlay.restoreState()
overlay.save()

(target / "values.json").write_text(json.dumps({"customer_name": "Player One document test"}), encoding="utf-8")
