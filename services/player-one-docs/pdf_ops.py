#!/usr/bin/env python3
"""Pinned PDF operations used by the player-one-docs command."""

from __future__ import annotations

import importlib.metadata
import json
import os
import sys
from pathlib import Path
from typing import Any

from pypdf import PdfReader, PdfWriter


def emit(value: dict[str, Any]) -> None:
    print(json.dumps(value, indent=2, ensure_ascii=False))


def scalar(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, (list, tuple)):
        return [scalar(item) for item in value]
    return str(value)


def metadata(reader: PdfReader) -> dict[str, Any]:
    source = reader.metadata or {}
    return {str(key): scalar(value) for key, value in source.items()}


def fields(reader: PdfReader) -> dict[str, Any]:
    raw = reader.get_fields() or {}
    result: dict[str, Any] = {}
    for name, field in raw.items():
        result[str(name)] = {
            "type": scalar(field.get("/FT")),
            "value": scalar(field.get("/V")),
            "default": scalar(field.get("/DV")),
            "alternateName": scalar(field.get("/TU")),
            "flags": scalar(field.get("/Ff")),
            "choices": scalar(field.get("/Opt")),
        }
    return result


def inspect_pdf(filename: str) -> dict[str, Any]:
    reader = PdfReader(filename)
    pages = []
    for number, page in enumerate(reader.pages, start=1):
        box = page.mediabox
        pages.append({
            "number": number,
            "widthPoints": float(box.width),
            "heightPoints": float(box.height),
            "rotation": int(page.get("/Rotate", 0) or 0),
        })
    form_fields = fields(reader)
    return {
        "ok": True,
        "file": str(Path(filename).resolve()),
        "encrypted": reader.is_encrypted,
        "pageCount": len(reader.pages),
        "pages": pages,
        "metadata": metadata(reader),
        "fieldCount": len(form_fields),
        "fields": form_fields,
    }


def validate_pdf(filename: str) -> dict[str, Any]:
    errors: list[str] = []
    warnings: list[str] = []
    try:
        reader = PdfReader(filename, strict=True)
        if reader.is_encrypted:
            warnings.append("PDF is encrypted; content validation may require a password")
        for number, page in enumerate(reader.pages, start=1):
            try:
                _ = page.mediabox
                page.get_contents()
            except Exception as exc:  # pypdf exposes format-specific exception classes inconsistently
                errors.append(f"page {number}: {exc}")
        page_count = len(reader.pages)
    except Exception as exc:
        errors.append(str(exc))
        page_count = 0
    return {"ok": not errors, "file": str(Path(filename).resolve()), "pageCount": page_count, "errors": errors, "warnings": warnings}


def write_writer(writer: PdfWriter, output: str) -> None:
    Path(output).parent.mkdir(parents=True, exist_ok=True)
    with open(output, "wb") as stream:
        writer.write(stream)


def fill_pdf(filename: str, values_file: str, output: str) -> dict[str, Any]:
    reader = PdfReader(filename)
    with open(values_file, encoding="utf-8") as stream:
        values = json.load(stream)
    if not isinstance(values, dict):
        raise ValueError("values JSON must be an object keyed by PDF field name")
    available = fields(reader)
    unknown = sorted(set(values) - set(available))
    if unknown:
        raise ValueError(f"unknown form fields: {', '.join(unknown)}")
    writer = PdfWriter()
    writer.clone_document_from_reader(reader)
    for page in writer.pages:
        writer.update_page_form_field_values(page, values, auto_regenerate=False)
    write_writer(writer, output)
    return {"ok": True, "output": str(Path(output).resolve()), "filledFields": sorted(values)}


def merge_pdfs(output: str, inputs: list[str]) -> dict[str, Any]:
    writer = PdfWriter()
    for filename in inputs:
        writer.append(filename)
    write_writer(writer, output)
    return {"ok": True, "output": str(Path(output).resolve()), "inputCount": len(inputs), "pageCount": len(writer.pages)}


def split_pdf(filename: str, output_dir: str) -> dict[str, Any]:
    reader = PdfReader(filename)
    target = Path(output_dir)
    target.mkdir(parents=True, exist_ok=True)
    outputs = []
    for number, page in enumerate(reader.pages, start=1):
        writer = PdfWriter()
        writer.add_page(page)
        output = target / f"page-{number:03d}.pdf"
        write_writer(writer, str(output))
        outputs.append(str(output.resolve()))
    return {"ok": True, "pageCount": len(outputs), "outputs": outputs}


def rotate_pdf(filename: str, degrees: int, output: str) -> dict[str, Any]:
    reader = PdfReader(filename)
    writer = PdfWriter()
    for page in reader.pages:
        page.rotate(degrees)
        writer.add_page(page)
    write_writer(writer, output)
    return {"ok": True, "output": str(Path(output).resolve()), "pageCount": len(writer.pages), "degrees": degrees}


def overlay_pdf(filename: str, overlay_filename: str, output: str, operation: str) -> dict[str, Any]:
    reader = PdfReader(filename)
    overlays = PdfReader(overlay_filename)
    if not overlays.pages:
        raise ValueError("overlay PDF contains no pages")
    writer = PdfWriter()
    for index, page in enumerate(reader.pages):
        overlay = overlays.pages[min(index, len(overlays.pages) - 1)]
        page.merge_page(overlay, over=True)
        writer.add_page(page)
    write_writer(writer, output)
    return {"ok": True, "operation": operation, "output": str(Path(output).resolve()), "pageCount": len(writer.pages)}


def doctor() -> dict[str, Any]:
    packages = ["markitdown", "pdfplumber", "pypdf", "python-pptx", "reportlab"]
    versions: dict[str, str | None] = {}
    for package in packages:
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = None
    return {"ok": all(versions.values()), "python": sys.version.split()[0], "packages": versions}


def main(argv: list[str]) -> dict[str, Any]:
    if not argv:
        raise ValueError("missing PDF operation")
    command, *args = argv
    if command == "doctor":
        return doctor()
    if command == "inspect":
        return inspect_pdf(args[0])
    if command == "validate":
        return validate_pdf(args[0])
    if command == "fields":
        reader = PdfReader(args[0])
        values = fields(reader)
        return {"ok": True, "file": str(Path(args[0]).resolve()), "fieldCount": len(values), "fields": values}
    if command == "fill":
        return fill_pdf(args[0], args[1], args[2])
    if command == "merge":
        return merge_pdfs(args[0], args[1:])
    if command == "split":
        return split_pdf(args[0], args[1])
    if command == "rotate":
        return rotate_pdf(args[0], int(args[1]), args[2])
    if command in {"overlay", "watermark"}:
        return overlay_pdf(args[0], args[1], args[2], command)
    raise ValueError(f"unknown PDF operation: {command}")


if __name__ == "__main__":
    try:
        emit(main(sys.argv[1:]))
    except Exception as exc:
        print(f"player-one-docs PDF helper: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
