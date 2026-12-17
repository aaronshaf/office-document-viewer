"""Fixed label / heuristic class order. Index in this list is the class id."""

CLASSES: list[str] = [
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
    # label-set v2 (appended: class ids are positional and must match lineRoleLabels.ts)
    "code",
]

CLASS_TO_INDEX: dict[str, int] = {name: i for i, name in enumerate(CLASSES)}
NUM_CLASS: int = len(CLASSES)
