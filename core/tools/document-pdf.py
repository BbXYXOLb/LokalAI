"""Bounded PDF operations invoked by the desktop document tools."""
import json
import sys

import pymupdf


def pages(request):
    with pymupdf.open() as result:
        total = 0
        for item in request["inputs"]:
            with pymupdf.open(item["file"]) as source:
                first = item.get("first", 1)
                last = item.get("last", source.page_count)
                total += last - first + 1
                if not 1 <= first <= last <= source.page_count or total > 500:
                    raise ValueError("Page range outside document or 500-page limit")
                result.insert_pdf(source, from_page=first - 1, to_page=last - 1,
                                  rotate=item.get("rotate", -1))
        result.save(request["output"], garbage=3)


def replace(request):
    count = 0
    with pymupdf.open(request["input"]) as document:
        if document.page_count > 500:
            raise ValueError("500-page limit exceeded")
        font = pymupdf.Font("helv")
        replacement = request["replacement"]
        if any(not font.has_glyph(ord(char)) for char in replacement):
            raise ValueError("Replacement glyph not available")
        for page in document:
            hits = [rect for rect in page.search_for(request["find"])
                    if page.get_textbox(rect).strip() == request["find"]]
            if not hits:
                continue
            count += len(hits)
            if count > 1000:
                raise ValueError("1000-match limit exceeded")
            for rect in hits:
                page.add_redact_annot(rect, fill=False, cross_out=False)
            page.apply_redactions(images=0, graphics=0)
            if not replacement:
                continue
            page.insert_font(fontname="LokalAIFont", fontbuffer=font.buffer)
            for rect in hits:
                # Keep the replacement within the source text area and preserve other content.
                size = min(0.76 * rect.height, rect.width / font.text_length(replacement, fontsize=1))
                if size < 4:
                    raise ValueError("Replacement does not fit")
                baseline = pymupdf.Point(rect.x0, rect.y1 - rect.height * 0.24)
                page.insert_text(baseline, replacement, fontname="LokalAIFont", fontsize=size)
        if not count:
            raise ValueError("Text not found in PDF")
        document.save(request["output"], garbage=4)
    return count


with open(sys.argv[1], encoding="utf-8") as config:
    settings = json.load(config)
if settings["operation"] == "pages":
    pages(settings)
    print(0)
elif settings["operation"] == "read":
    with pymupdf.open(settings["input"]) as document:
        first = settings.get("first", 1)
        last = min(settings.get("last", document.page_count), document.page_count)
        if not 1 <= first <= last:
            raise ValueError("Page range outside document")
        for index in range(first - 1, last):
            print(document[index].get_text(sort=True), end="\f")
elif settings["operation"] == "raster":
    with pymupdf.open(settings["input"]) as document:
        page = document[settings["page"] - 1]
        scale = 2500 / max(page.rect.width, page.rect.height)
        page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False).save(settings["output"])
elif settings["operation"] == "replace":
    print(replace(settings))
else:
    raise ValueError("Unknown operation")
