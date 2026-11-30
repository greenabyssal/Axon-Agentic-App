/**
 * Built-in "Short-form Editor" skill: how to edit a clip like a Short (jump cuts, zoom per cut,
 * punch-ins, transitions) with Axon's Clipper tools, as reusable recipes. The user can edit it in
 * Settings -> Skills; recipes learned from reference videos are saved next to it in recipes/.
 */
export const SHORT_FORM_EDITOR_SKILL = `---
name: Short-form Editor
description: Edit clips like viral Shorts/Reels/TikToks - jump cuts, zoom per cut, punch-ins on reactions, zoom_ghost/flash/whip transitions, multi-moment montages - and copy the look of a reference video as a reusable recipe.
---

# Short-form Editor

Use this when the user wants a clip to look *edited* (not just cut): "bikin kayak Shorts", "kasih zoom", "jump cut", "transisi", "tiru gaya video ini", "pakai preset gaming".

## How editing works in Axon
- **Pieces** (\`cuts\` on edit_clip / add_clip): one clip can stitch several source moments in play order. Take every time from search_transcript; never guess. Each piece may set \`zoom\` (1-3) and \`transition\` into it.
- **Pacing** (\`pacing\` on set_clip_style): the renderer edits automatically.
  - \`trimSilences\` + \`silenceGapSec\`: cut pauses between words (jump cuts).
  - \`zoomRhythm\`: zoom levels cycled per piece; the zoom change hides each jump cut. In split_facecam it zooms the facecam panel, in center the whole crop.
  - \`punchInZoom\`: extra zoom on reaction pieces ("oh my gosh!", "no way", "anjir").
  - \`jumpTransition\`: transition where the clip jumps to another moment: \`cut\`, \`zoom_ghost\` (zoom pulse + afterimage + blur), \`flash\` (white flash), \`whip\` (fast sideways slide).
- Pieces' own \`zoom\`/\`transition\` win over pacing. After changes, render_clips; then mix_clip_audio for music/SFX (put an impact SFX on the reveal).

## Recipes (apply with set_clip_style)

### gaming-facecam - streamer reaction Short (facecam top, title bar, gameplay)
\`\`\`json
{"layout":"split_facecam","captionStyle":"word_pop","pacing":{"trimSilences":true,"silenceGapSec":0.35,"zoomRhythm":[1.08,1.22],"punchInZoom":1.32,"jumpTransition":"zoom_ghost"}}
\`\`\`
- Needs facecam {x,y,w,h}: call detect_facecam; if it finds none, ask the user to drag a box around the facecam in the clip panel.
- Title: short, curiosity, 1-2 words in red via hookHighlight ("Foltyn opened the WRONG TRUNK in GTA 6").
- Story in 3 beats: setup (1-3 s) -> build-up attempts -> the payoff/reaction. A montage of several attempts (cuts) beats one long take.
- Keep 15-35 s. Use zoom_ghost only where the story jumps (once or twice), not on every cut.

### talking-head - one person talking to camera
\`\`\`json
{"layout":"center","captionStyle":"word_pop","pacing":{"trimSilences":true,"silenceGapSec":0.4,"zoomRhythm":[1.0,1.12],"punchInZoom":1.2,"jumpTransition":"cut"}}
\`\`\`
- Open on the boldest sentence. Jump cuts every 2-4 s are normal; flash only between topics.

### podcast - two or more people, calmer pace
\`\`\`json
{"layout":"center","captionStyle":"sentence","pacing":{"trimSilences":true,"silenceGapSec":0.6,"zoomRhythm":[1.0,1.08],"punchInZoom":null,"jumpTransition":"cut"}}
\`\`\`
- Keep whole thoughts; only trim long pauses. One clear question -> answer arc.

## Copy a reference video's look
1. Get the file: a "📎 Video:" path, find_local_videos, or download_youtube_video for a link.
2. analyze_reference_style on it. It measures layout, cut rate, zoom per cut, flashes and blur transitions, and suggests a pacing.
3. Afterimage/ghost transitions, caption style and music are not measurable: ask the user or keep the closest recipe's values.
4. Apply with set_clip_style (plus pieces with cuts if the reference is a montage), render, show the user.
5. When they like it, save_edit_recipe with a clear name so it appears under recipes/ in this skill.

## Saved recipes
Recipes learned from earlier references live in this skill's recipes/ folder (listed below when present). Load one with use_skill {"slug":"short-form-editor","file":"recipes/<name>.md"} and apply its JSON the same way.
`;
