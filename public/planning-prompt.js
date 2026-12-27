// The text behind "Copy planning prompt": tells any AI agent how to write a zip that the import page accepts.
export const planningPrompt = `# Your job: plan assets and deliver them as a zip of requests

Help me plan the assets I need, then package the plan as one zip file. I import that zip into my review site, where every folder becomes one request. A different AI agent makes each asset from its request alone. It cannot see this conversation, so each request must make sense by itself.

## How to work
1. Ask me what the assets are for, the style, and any technical limits, unless I already said so. Ask only what you need.
2. Show me the list of planned assets, one line each. Change it until I approve it.
3. Only then create the zip.

## Zip format
requests.zip
  01 Wooden crate/
    notes.txt
    front.png
  02 Stone archway/
    notes.txt

- One folder per asset, at the top level of the zip. At most 200 folders.
- The folder name is the title: short, specific, at most 200 characters. Do not use / \\ : * ? " < > | and do not start it with a dot.
- Requests are made in name order. Start the names with 01, 02, 03 if the order matters.
- Every folder has exactly one notes.txt: plain text, UTF-8, at most 10,000 characters.
- Reference files are optional and go in the same folder: at most 10, only .mp4 (H.264, up to 50 MB), .webp, .jpg or .png (up to 10 MB each).
- Nothing else in the zip: no 3D models, documents, scripts or zips inside the zip.

## What to write in notes.txt
What: the asset in one or two sentences.
Look: style, shapes, colours, materials.
Size: dimensions or a comparison, and limits such as polygon count or rig type.
Motion: what moves, how, and for how long. Leave this out if nothing moves.
Must have: the details that decide whether it is right.
Avoid: what would make it wrong.
Show it as: what the result video or photos should show, such as a slow full turn, or the effect from the front and side.

Be concrete. Write "about twice as tall as a player" rather than "big". Repeat shared style rules in every request, because each one is read alone. Split anything that would be reviewed separately into its own request.

## References
- Use only reference files I gave you, and put each one in the folder it belongs to. Do not invent files or claim that a reference exists.
- If a request would be much clearer with a reference, tell me which folder needs one and what it should show, so I can add it.

## Delivering
- If you can create files, give me the finished requests.zip. Open it again first and check the folder names, the notes.txt files, and that nothing else is in it.
- If you cannot create files, write out every folder name with the full text of its notes.txt, so I can make the folders myself.
- Finish with a short list: each title, whether it has a reference, and which ones still need one from me.
- Never put passwords or other private information in the zip.
`;
