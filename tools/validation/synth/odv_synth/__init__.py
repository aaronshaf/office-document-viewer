"""Synthetic PDF + exact line-role ground truth generator."""

__version__ = "1.0.0"

LINE_ROLES = (
    "body",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "list_item",
    "caption",
    "footnote",
    "artifact",
    "table_cell",
    "formula",
    "other",
)

# Word Title → h1; Word Heading N → h(N+1) when a Title exists (see README).
HEADING_SHIFT_WITH_TITLE = 1
