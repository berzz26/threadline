#!/usr/bin/env python3

import json
import re
import sys
from pathlib import Path
from datetime import datetime, timezone
from collections import defaultdict


def safe_name(name):
    name = re.sub(r'[\\/:*?"<>|]', "-", name)
    name = re.sub(r"\s+", " ", name).strip()
    return name[:100] or "Untitled"


def timestamp(value):
    if not value:
        return "Unknown"

    try:
        return datetime.fromtimestamp(
            float(value), timezone.utc
        ).strftime("%Y-%m-%d %H:%M:%S UTC")
    except (ValueError, TypeError, OSError):
        return "Unknown"


def extract_content(content):
    """Extract readable text while retaining markers for non-text parts."""

    if not isinstance(content, dict):
        return str(content) if content is not None else ""

    parts = content.get("parts", [])
    output = []

    for part in parts:
        if isinstance(part, str):
            output.append(part)

        elif isinstance(part, dict):
            # Common text-bearing structures
            if isinstance(part.get("text"), str):
                output.append(part["text"])
            else:
                # Do not silently discard unknown multimodal content.
                output.append(
                    "\n> [Non-text content: "
                    + ", ".join(part.keys())
                    + "]\n"
                )

        else:
            output.append(f"\n> [Unsupported content: {type(part).__name__}]\n")

    if output:
        return "\n".join(output)

    # Preserve a marker if the content has an unfamiliar structure.
    return (
        "> [Content could not be rendered as ordinary text. "
        f"Content type: `{content.get('content_type', 'unknown')}`]"
    )


def load_conversations(export_dir):
    files = sorted(export_dir.glob("conversations-*.json"))

    if not files:
        raise RuntimeError(
            "No conversations-*.json files found in " + str(export_dir)
        )

    conversations = []

    for file in files:
        print(f"Reading {file.name}")

        with file.open(encoding="utf-8") as f:
            data = json.load(f)

        if isinstance(data, list):
            conversations.extend(data)
        elif isinstance(data, dict):
            conversations.extend(data.get("conversations", []))

    return conversations


def render_conversation(conv, output_dir):
    title = conv.get("title") or "Untitled Conversation"
    conversation_id = conv.get("conversation_id") or conv.get("id", "unknown")

    mapping = conv.get("mapping", {})
    if not isinstance(mapping, dict):
        mapping = {}

    # Build parent -> children relationships.
    children = defaultdict(list)

    for node_id, node in mapping.items():
        if not isinstance(node, dict):
            continue

        parent = node.get("parent")
        children[parent].append(node_id)

    # Keep sibling order deterministic.
    def sort_key(node_id):
        node = mapping.get(node_id, {})
        message = node.get("message") or {}
        return (
            message.get("create_time") or 0,
            node_id
        )

    for parent in children:
        children[parent].sort(key=sort_key)

    # Walk the tree from root nodes, retaining every reachable node.
    roots = [
        node_id
        for node_id, node in mapping.items()
        if isinstance(node, dict) and (
            node.get("parent") is None
            or node.get("parent") not in mapping
        )
    ]

    ordered = []
    visited = set()

    def walk(node_id, depth=0):
        if node_id in visited:
            return

        visited.add(node_id)
        ordered.append((node_id, depth))

        for child_id in children.get(node_id, []):
            walk(child_id, depth + 1)

    for root in sorted(roots, key=sort_key):
        walk(root)

    # Include disconnected nodes rather than dropping them.
    for node_id in sorted(mapping, key=sort_key):
        if node_id not in visited:
            walk(node_id)

    # Markdown output
    lines = [
        "---",
        f"title: {json.dumps(title, ensure_ascii=False)}",
        f"conversation_id: {json.dumps(str(conversation_id))}",
        f"created: {json.dumps(timestamp(conv.get('create_time')))}",
        f"updated: {json.dumps(timestamp(conv.get('update_time')))}",
        f"model: {json.dumps(str(conv.get('default_model_slug') or 'unknown'))}",
        "tags:",
        "  - chatgpt",
        "  - conversation",
        "---",
        "",
        f"# {title}",
        "",
        f"- **Created:** {timestamp(conv.get('create_time'))}",
        f"- **Updated:** {timestamp(conv.get('update_time'))}",
        f"- **Conversation ID:** `{conversation_id}`",
        "",
    ]

    for node_id, depth in ordered:
        node = mapping.get(node_id, {})
        message = node.get("message")

        # Structural nodes do not contain messages.
        if not isinstance(message, dict):
            continue

        author = message.get("author") or {}
        role = author.get("role", "unknown")
        content = message.get("content") or {}

        if role == "system":
            continue

        if role == "user":
            label = "User"
        elif role == "assistant":
            label = "Assistant"
        else:
            label = role.title()

        created = timestamp(message.get("create_time"))
        parent = node.get("parent")

        lines.extend([
            f"## {label} — {created}",
            "",
            f"<!-- node: {node_id} | parent: {parent} | depth: {depth} -->",
            "",
            extract_content(content),
            "",
        ])

        # Keep model information when available.
        model = message.get("metadata", {}).get("model_slug")
        if model:
            lines.extend([
                f"<sub>Model: `{model}`</sub>",
                ""
            ])

    # Avoid filename collisions.
    filename = safe_name(title) + ".md"
    destination = output_dir / filename

    if destination.exists():
        destination = output_dir / (
            safe_name(title) + " " + str(conversation_id)[:8] + ".md"
        )

    destination.write_text("\n".join(lines), encoding="utf-8")


def main():
    if len(sys.argv) != 3:
        print(
            "Usage: python convert.py "
            "/path/to/export /path/to/obsidian/Conversations"
        )
        sys.exit(1)

    export_dir = Path(sys.argv[1]).expanduser()
    output_dir = Path(sys.argv[2]).expanduser()

    output_dir.mkdir(parents=True, exist_ok=True)

    conversations = load_conversations(export_dir)

    print(f"\nFound {len(conversations)} conversations.")

    for index, conv in enumerate(conversations, 1):
        render_conversation(conv, output_dir)

        if index % 100 == 0:
            print(f"Converted {index}/{len(conversations)}")

    print(f"\nDone. Converted {len(conversations)} conversations.")


if __name__ == "__main__":
    main()
