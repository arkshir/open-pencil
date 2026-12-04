# Research: Generating Godot 4 Components from OpenPencil Designs

**Question:** Can we develop a feature in OpenPencil to generate Godot components (scenes, scripts, themes, and assets) from OpenPencil designs and component sets?

**Verdict:** **Yes — highly feasible and architecturally clean**, with clear fidelity boundaries. OpenPencil already stores a framework-neutral `SceneGraph` (auto layout, variables/modes, rich text, component properties, variants, and Reka-modeled `Behaviour` metadata) in `@open-pencil/scene-graph`. Godot 4's text-based `.tscn` (scene), `.tres` (resource/theme), `.gd` (GDScript 2.0 `@tool`), and `.gdshader` (`canvas_item`) formats are deterministic, human-readable, and easy to emit from a new dedicated package (`packages/godot`) without coupling to DOM/CSS. The main constraints are **visual/layout fidelity gaps** between Figma/CSS and Godot's `Control` system (single-fill `StyleBoxFlat`, no native CSS `space-between` or arbitrary flex-wrap alignment, no rounded-corner clipping via `clip_contents`, no native layer/backdrop blur without shaders, and limited `Control` rotation inside `Container`s).

---

## 1. OpenPencil's Current Component-Generation Pipeline

OpenPencil's existing Vue/React component generator lives in `packages/dom-css` and is consumed by the app Code panel (`src/app/code/`) and the CLI Storybook exporter (`packages/cli/src/commands/export/storybook/`).

### 1.1 Pipeline Architecture

1. **Framework-neutral source model (`@open-pencil/scene-graph`)**
   - **Nodes, layout, paints, text, variables, motion:** `packages/scene-graph/src/types.ts` (`SceneNode` L812–1099, `Fill` L242–271, `Stroke` L311–317, `Effect` L384–412, `ComponentPropertyDefinition` L1125–1134, `VariableType` L1137–1138).
   - **Behaviours:** `packages/scene-graph/src/behaviours/kinds.ts` defines 22 `BEHAVIOUR_KINDS` (L2–25), 6 `OVERLAY_KINDS` (L34–41), 6 `INTERACTION_STATES` (`rest`, `hover`, `pressed`, `focus`, `disabled`, `invalid`, L53–60), `BEHAVIOUR_CONTRACTS` (L148–271), and `LISTING_PARTS` (`group`, `label`, `separator`, L296). Stored as `content` plugin data on `COMPONENT` / `COMPONENT_SET` nodes (`packages/docs/development/behaviours-and-preview.md` L12–21).
   - **Per-axis sizing:** `packages/scene-graph/src/layout/sizing.ts` (`packages/scene-graph/AGENTS.md` L23).
   - **Rich text & units:** `lineHeightPixels`, `textLengthPixels`, `textListItems` (`packages/scene-graph/AGENTS.md` L21–22).

2. **DOM/CSS-coupled behaviour & component model (`packages/dom-css`)**
   - `packages/dom-css/src/behaviours/args.ts` (`behaviourArgs`, L71–97): reads `SceneGraph` + `readBehaviour()` to extract boolean props, interaction states, and `filled` variant property. **This is 100% SceneGraph-level** (imports only `@open-pencil/scene-graph`).
   - `packages/dom-css/src/behaviours/states/model.ts` (`stateStyles`, `ownerVariants` L117–120, `difference` L21–30): **DOM/CSS-coupled**. It projects every variant through `projectVariant` into `DesignElement` + `DesignStyleDeclaration` (CSS properties), then diffs CSS declarations across variants to produce `StateStyles` / `StateRule` (`packages/dom-css/src/behaviours/states/types.ts` L30–78).
   - `packages/dom-css/src/export/components/model.ts` (`componentModel`, L485–578): builds a `ComponentModel` for 20 `GENERATED_KINDS` + item kinds + `'plain'` (L61–88). It combines:
     - **Reusable SceneGraph-level logic** (currently living inside `packages/dom-css`):
       - `behaviourArgs()` (`behaviours/args.ts`)
       - `ownerVariants()` (`behaviours/states/model.ts` L117–120)
       - `drawsAsMain()` (`export/components/drawn.ts` L71–77 — pure `SceneGraph` comparison of `DRAWN` and `LAYOUT` fields)
       - `shownText()` (`export/components/references.ts` L93–107)
       - Part slot mapping (`partPaths`, `model.ts` L261–272) and property extraction (`booleanProps`, `slotProps`, `textProps` in `properties.ts` — though currently typed over `StateElement[]`, the lookup uses `findLayerByPath(graph, variant.id, path)`).
     - **DOM/CSS-specific logic** (not reusable for Godot):
       - `StateStyles`, CSS selectors, `data-state` / `data-invalid` / `:hover` / `:focus-visible` conditions (`behaviours/states/types.ts` L9–27).
       - `borderBoxes()`, `resetButtons()`, `freePlacedParts()`, `blockRoot()`, `placementOnly()` (CSS regex `PLACEMENT` in `references.ts` L56–60).
       - `shaders.ts` (imports React/Vue `shaders` library, L67–83) and `motion.ts` (emits Motion JS spring functions via `@open-pencil/emit`, L28–125).
       - `react/` and `vue/` printers using `@open-pencil/emit` (`es`, `jsx`, `vue`).

3. **App Code panel (`src/app/code/` & `src/components/CodePanel.vue`)**
   - `CodeSource` in `src/app/code/templates.ts` (L4): `'design-jsx' | 'html-css' | 'vue' | 'react' | 'markdown'`.
   - `src/app/code/generated.ts`: `generatedCodeAsync` (L48–63) calls `layerComponents(graph, nodeIds, source, ...)` (`packages/dom-css/src/export/components/layers.ts` L35–54) and concatenates multi-file output in `componentFiles()` (L32–41) using file-header comments (`<!-- path -->`, `/* path */`, `// path`).
   - `src/components/CodePanel.vue` (L150–173): `sourceOptions` dropdown selects the target, `readOnly` (L164) marks generated component targets (`vue`, `react`) as read-only, and `stylingOptions` toggles CSS vs Tailwind.

4. **CLI & Core IO (`packages/core/src/io/` & `packages/cli/src/commands/export/`)**
   - Core `IORegistry` (`packages/core/src/io/registry.ts` L5–80) registers `IOFormatAdapter`s (`packages/core/src/io/types.ts` L142–171) whose `ExportResult` supports a primary file `data` plus sidecar `assets?: ExportAsset[]` (L102–117).
   - Multi-file directory exports that need manifests, watch mode, and conflict protection (like Storybook) live beside `IORegistry` as a dedicated CLI export handler (`packages/cli/src/commands/export/index.ts` L29–30, L387–388; `packages/cli/src/commands/export/storybook/index.ts` L120–218 with atomic staging + manifest).

---

## 2. What a "Godot 4 Component" Is

In Godot 4, a reusable UI component is a **scene bundle** rather than a single-file markup template:

| File | Role | Format Spec (Official Godot 4 Docs) |
| --- | --- | --- |
| `<ComponentName>.tscn` | Reusable UI scene tree (`Control` / `Container` hierarchy, inline `[sub_resource]` styleboxes/fonts, `[ext_resource]` references to script, sub-scenes, textures, theme) | [TSCN file format](https://docs.godotengine.org/en/stable/contributing/development/file_formats/tscn.html) (`[gd_scene format=3 uid="uid://..."]`) |
| `<ComponentName>.gd` | Optional GDScript 2.0 script with `@tool`, `class_name`, `@export` / `@export_enum` properties + setters (live editor preview), and `signal`s | [Running code in the editor (`@tool`)](https://docs.godotengine.org/en/stable/tutorials/plugins/running_code_in_the_editor.html), [GDScript exported properties](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html) |
| `theme.tres` (or `<Mode>.tres`) | Shared `Theme` resource defining `StyleBoxFlat`s, colors, fonts, font sizes, constants, and `theme_type_variation`s | [Theme class reference](https://docs.godotengine.org/en/stable/classes/class_theme.html), [GUI skinning / Using the theme editor](https://docs.godotengine.org/en/stable/tutorials/ui/gui_skinning.html) |
| `assets/*.svg` / `*.png` / `*.ttf` | Raster/SVG textures and font files referenced via `res://` paths | [Importing images](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html) |
| `*.gdshader` (optional) | `shader_type canvas_item;` shaders for effects `StyleBoxFlat` cannot draw (backdrop blur, gradients with rounded corners, custom shaders) | [CanvasItem shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/canvas_item_shader.html) |

**Important Godot 4.4+ UID detail:** Godot 4.4+ relies heavily on `uid://` identifiers (including standalone `.uid` sidecar files) so references survive file renames/moves ([TSCN format](https://docs.godotengine.org/en/stable/contributing/development/file_formats/tscn.html)). External generators **should omit or leave `uid` optional on `[ext_resource]`** (Godot automatically resolves by `path="res://..."` and assigns/caches UIDs on first project import) or generate deterministic valid base-36 UIDs only if writing a full project. Generating `path="res://..."` without stale/colliding UIDs is the safest approach when exporting into an existing Godot project.

---

## 3. Exact Mapping: OpenPencil SceneGraph + Behaviours + Tokens → Godot 4

### 3.1 Layout Mapping

| OpenPencil (`SceneNode`) | Godot 4 (`Control` / `Container`) | Fidelity & Caveats |
| --- | --- | --- |
| `layoutMode: 'NONE'` (absolute) | `Control` (or `Panel` if styled) with `layout_mode = 1` (anchors) + `anchor_*` / `offset_*` derived from `horizontalConstraint` / `verticalConstraint` (`MIN`, `CENTER`, `MAX`, `STRETCH`, `SCALE`) | **High.** Godot's anchor/offset model maps cleanly to Figma constraints (`SCALE` maps to fractional anchors `x / parent.w`). |
| `layoutMode: 'HORIZONTAL'` / `'VERTICAL'` (`layoutWrap: 'NO_WRAP'`) | `HBoxContainer` / `VBoxContainer` (`theme_override_constants/separation = itemSpacing`) | **High** for `MIN`/`CENTER`/`MAX` (`alignment = 0/1/2`). **Gap:** `primaryAxisAlign: 'SPACE_BETWEEN'` has no native `BoxContainer` property — requires inserting `Control` spacer nodes with `size_flags_horizontal/vertical = SIZE_EXPAND_FILL` between children. |
| `layoutWrap: 'WRAP'` | `HFlowContainer` / `VFlowContainer` (`theme_override_constants/h_separation`, `v_separation`) | **Medium.** `FlowContainer` lacks full flexbox `align-content: space-between` and per-line cross-axis stretch parity. |
| `layoutMode: 'GRID'` | `GridContainer` (`columns = gridTemplateColumns.length`, `h_separation`, `v_separation`) | **Low–Medium.** `GridContainer` has no explicit column/row span (`gridPosition` spans) or CSS `fr`/`minmax()` track sizing; all columns auto-size from children's `size_flags`. |
| Padding (`paddingTop/Right/Bottom/Left`) | If node has background/border: `PanelContainer` with `StyleBoxFlat.content_margin_*`. Otherwise: `MarginContainer` with `theme_override_constants/margin_*` wrapping the inner `BoxContainer`. | **High.** Note: a styled auto-layout frame (`FRAME` with fill + `layoutMode: 'HORIZONTAL'`) requires **two nodes** in Godot (`PanelContainer` → `HBoxContainer`), because `BoxContainer` cannot draw a `StyleBox` background itself. |
| Sizing (`HUG` / `FILL` / `FIXED` via `layout/sizing.ts`) | **FIXED:** `custom_minimum_size = Vector2(w, h)` + `SIZE_SHRINK_BEGIN` (`0`). **HUG:** `custom_minimum_size = Vector2(0, 0)` + `SIZE_SHRINK_BEGIN`. **FILL (primary):** `SIZE_EXPAND_FILL` (`3`) + `size_flags_stretch_ratio = layoutGrow`. **FILL (counter):** `SIZE_FILL` (`1`). | **High** for `HUG`/`FILL`/`FIXED`. **Gap:** `maxWidth` / `maxHeight` and `targetAspectRatio` have no built-in `Control` properties (except `AspectRatioContainer` for aspect ratio). |
| `layoutPositioning: 'ABSOLUTE'` inside auto layout | Godot `Container`s force-position *all* `Control` children unless `top_level = true` (which breaks parent-relative coords). Workaround: wrap in a root `Control` with a sibling `BoxContainer` + overlay `Control`, or skip container and use anchors. | **Medium.** Requires wrapper node when mixing auto-layout flow children with absolute-positioned badges/overlays. |
| `clipsContent: true` | `Control.clip_contents = true` | **Gap for rounded corners:** `Control.clip_contents` only clips to the **axis-aligned rectangle** ([Control class reference](https://docs.godotengine.org/en/stable/classes/class_control.html)). Clipping to rounded corners requires `CanvasItem.clip_children = CLIP_CHILDREN_AND_DRAW` (`2`) on a `Panel` drawing a rounded `StyleBoxFlat` (with caveats on anti-aliasing and nested clips). |
| `rotation` (`SceneNode.rotation`) | `Control.rotation` (radians) + `Control.pivot_offset = Vector2(w / 2, h / 2)` | **Gap:** Godot `Container`s do **not** respect rotated bounding boxes when computing layout, and `pivot_offset` does not auto-update on resize without a script (`resized` signal). |

### 3.2 Styling & Visuals Mapping

| OpenPencil (`Fill`, `Stroke`, `Effect`, Corners) | Godot 4 (`StyleBoxFlat`, `CanvasItem`, Shaders) | Fidelity & Caveats |
| --- | --- | --- |
| Single `SOLID` fill + uniform `Stroke` + `cornerRadius` (incl. `independentCorners`) + single `DROP_SHADOW` | `StyleBoxFlat`: `bg_color`, `border_width_top/right/bottom/left`, `border_color`, `corner_radius_top_left/top_right/bottom_right/bottom_left`, `shadow_size`, `shadow_color`, `shadow_offset` ([StyleBoxFlat docs](https://docs.godotengine.org/en/stable/classes/class_styleboxflat.html)) | **High** for standard UI cards/buttons. **Exact limits of `StyleBoxFlat`:** (1) only **one** `bg_color`, (2) only **one** `border_color` (even though widths are per-side), (3) borders draw **inside** (`strokeAlign: 'CENTER'`/`'OUTSIDE'` must be approximated with `expand_margin_*`), (4) no dashed strokes, (5) `shadow_size` is a spread+blur hybrid and only **one** drop shadow is supported, (6) no `cornerSmoothing` (squircle). |
| `GRADIENT_LINEAR` / `GRADIENT_RADIAL` | `StyleBoxTexture` with `GradientTexture2D` (or `TextureRect` child with `GradientTexture2D`) | **Medium.** `GradientTexture2D` supports linear & radial gradients with stops ([GradientTexture2D docs](https://docs.godotengine.org/en/stable/classes/class_gradienttexture2d.html)), but `StyleBoxTexture` has **no corner radius or border** — rounded gradients require either `clip_children` or a `canvas_item` shader. Angular/diamond gradients require a shader. |
| Multiple fills / multiple shadows | Stacked child `Panel` nodes (with `mouse_filter = MOUSE_FILTER_IGNORE`) or a `canvas_item` shader | **Low–Medium.** Adds node overhead; better handled via optional shader or flattened SVG/PNG fallback for decorative layers. |
| `INNER_SHADOW`, `LAYER_BLUR`, `BACKGROUND_BLUR`, `GLASS`, `NOISE`, `TEXTURE` | Not supported by `StyleBoxFlat`. `BACKGROUND_BLUR` requires a `canvas_item` shader sampling `hint_screen_texture` via `textureLod(screen_texture, SCREEN_UV, blur)` + `BackBufferCopy` ([CanvasItem shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/canvas_item_shader.html)). | **Low (MVP: warn/skip; Phase 3: emit `.gdshader` for backdrop blur).** |
| `opacity` | `CanvasItem.modulate = Color(1, 1, 1, opacity)` (multiplies children) or `self_modulate` (self only) | **High.** Matches Figma layer opacity (`modulate`). |
| `blendMode` | `CanvasItemMaterial.blend_mode` supports only `MIX`, `ADD`, `SUB`, `MUL`, `PREMULT_ALPHA` ([CanvasItemMaterial docs](https://docs.godotengine.org/en/stable/classes/class_canvasitemmaterial.html)). | **Low.** CSS/Figma blend modes like `OVERLAY`, `SCREEN`, `SOFT_LIGHT`, `COLOR_DODGE` require custom shaders. |

### 3.3 Typography Mapping

| OpenPencil (`TEXT` node) | Godot 4 (`Label` / `RichTextLabel` / `FontVariation`) | Fidelity & Caveats |
| --- | --- | --- |
| Plain text (`styleRuns.length === 0`, no lists/links) | `Label` with `LabelSettings` (or theme overrides: `font`, `font_size`, `font_color`, `line_spacing`) + `horizontal_alignment`, `vertical_alignment`, `autowrap_mode`, `text_overrun_behavior` (for `textTruncation: 'ENDING'`), `max_lines_visible` (`maxLines`) | **High.** `LabelSettings` allows sharing text styles as `.tres` resources ([LabelSettings docs](https://docs.godotengine.org/en/stable/classes/class_labelsettings.html)). |
| Rich text (`styleRuns`, links, `textParagraphs` lists) | `RichTextLabel` with `bbcode_enabled = true`, `fit_content = true`, `scroll_active = false`. BBCode supports `[color]`, `[font_size]`, `[b]`, `[i]`, `[u]`, `[s]`, `[url]`, `[ul]`/`[ol]`, and `[font otv="wght=..." gl="..."]` ([RichTextLabel BBCode](https://docs.godotengine.org/en/stable/tutorials/ui/bbcode_in_richtextlabel.html)). | **High.** OpenPencil's `textListItems` (`@open-pencil/scene-graph/text`) maps directly to BBCode lists. |
| `fontWeight`, `italic`, `letterSpacing`, `fontVariations` | `FontVariation` wrapping a `FontFile` (`.ttf`/`.otf`): `variation_opentype = { "wght": fontWeight }`, `spacing_glyph = letterSpacingPx`, `variation_embolden`, `variation_transform` ([FontVariation docs](https://docs.godotengine.org/en/stable/classes/class_fontvariation.html)). | **High** when variable `.ttf` fonts are exported alongside the scene. **Caveat:** `lineHeight` in Figma is absolute/percent total line box height, whereas Godot's `line_spacing` is *extra* pixels added to the font's natural line height — requires computing `lineHeightPx - naturalLineHeight` (or using `FontVariation.spacing_top`/`spacing_bottom`). |

### 3.4 Vectors, Icons, and Images

- **Images (`Fill.type === 'IMAGE'`):** Export image bytes from `graph.images` to `assets/<hash>.png` (or `.webp`/`.jpg`) and reference via `TextureRect` (`expand_mode = EXPAND_IGNORE_SIZE`, `stretch_mode` mapped from `ImageScaleMode`: `FILL` → `STRETCH_KEEP_ASPECT_COVERED`, `FIT` → `STRETCH_KEEP_ASPECT_CENTERED`, `TILE` → `STRETCH_TILE`) ([TextureRect docs](https://docs.godotengine.org/en/stable/classes/class_texturerect.html)).
- **Vectors & Icons (`VECTOR`, `BOOLEAN_OPERATION`, `STAR`, `POLYGON`, named icons):** Export as `.svg` files using OpenPencil's existing SVG path/export pipeline (`packages/core/src/io/formats/svg/`) and reference in `TextureRect`.
- **ThorVG caveat (Godot 4):** Godot rasterizes SVGs at import time via **ThorVG** (or `DPITexture` for HiDPI re-rasterization) ([Importing images](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html)). ThorVG **does not render `<text>`**, ignores complex CSS `<style>` blocks, and has limited filter/`<use>` support. OpenPencil's vector/icon SVG output uses flat `<path>` elements with inline attributes, which is **ideal for ThorVG**, provided text is always emitted as `Label`/`RichTextLabel` rather than baked into SVG.

### 3.5 Components, Variants, Properties, and Instances

- **Sub-scenes (`INSTANCE`):** When an instance matches its main component (`drawsAsMain()`), emit `[ext_resource type="PackedScene" path="res://components/MyButton.tscn" id="..."]` and `[node name="MyButton" parent="..." instance=ExtResource("...")]`, passing overridden exported properties directly as node properties in `.tscn`. If an instance has structural/visual overrides beyond props, either use `[editable path="..."]` for minor tweaks or inline its layers (matching how `packages/dom-css/src/export/components/references.ts` L185–192 falls back to drawing its own layers).
- **Component properties (`TEXT`, `BOOLEAN`, `VARIANT`):**
  - Emit a companion `@tool` `.gd` script with `@export` properties and setters guarded by `if not is_node_ready(): return`:
    - `TEXT` → `@export var label_text: String = "Submit": set(v): ...` updating `$Label.text = v`
    - `BOOLEAN` → `@export var show_icon: bool = true: set(v): ...` updating `$Icon.visible = v`
    - `VARIANT` (non-interaction, e.g., `Size`, `Variant`) → `@export_enum("Primary", "Secondary") var variant: String = "Primary": set(v): _apply_variant()`
  - Because the script is `@tool`, changing any variant/text/boolean in the Godot Inspector updates the component **live in the Godot editor viewport** ([Running code in the editor](https://docs.godotengine.org/en/stable/tutorials/plugins/running_code_in_the_editor.html)).
- **Slots (`SLOT`):** In Godot, scene composition uses child nodes or `@export var content_scene: PackedScene`. A slot frame can be exposed as a named container node (e.g., `%ContentSlot` using Scene Unique Names) or an editable child path.

### 3.6 Behaviours, Interactive States, and Motion

Godot's built-in `Control` widgets map well to OpenPencil's `BEHAVIOUR_KINDS` (`packages/scene-graph/src/behaviours/kinds.ts`):

| OpenPencil Behaviour Kind | Godot 4 Native Node | State & Signal Mapping |
| --- | --- | --- |
| `button` | `Button` (or `PanelContainer` + `Button` overlay if button has complex multi-node children, since Godot's `Button` only has single text + single icon!) | Theme `StyleBox`es: `normal`, `hover`, `pressed`, `disabled`, `focus` ([Button docs](https://docs.godotengine.org/en/stable/classes/class_button.html)). Signal: `pressed`. **Key gotcha:** Godot's `Button` cannot auto-layout arbitrary child `Control`s inside its `StyleBox` margins without wrapping or using a `Button` with `flat = true` / custom `Container` + `mouse_entered`/`gui_input` script. |
| `toggle` | `Button` (`toggle_mode = true`) | `toggled(toggled_on: bool)` signal; `hover_pressed` stylebox. |
| `checkbox` | `CheckBox` | `toggled(toggled_on: bool)`; custom `checked`/`unchecked` icon overrides. |
| `switch` | `CheckButton` (or custom `BaseButton` + animated thumb `Panel`) | `toggled(toggled_on: bool)`. |
| `textField` / `textarea` | `LineEdit` / `TextEdit` | `text_changed`, `text_submitted`, `placeholder_text`, `normal`/`focus`/`read_only` styleboxes. |
| `numberField` | `SpinBox` | `value_changed(value: float)`, `min_value`, `max_value`, `step`. |
| `slider` | `HSlider` / `VSlider` | `value_changed`, `slider`/`grabber_area`/`grabber` theme overrides. |
| `progress` | `ProgressBar` | `value`, `min_value`, `max_value`, `background`/`fill` styleboxes. |
| `tabs` / `tab` | `TabContainer` or `TabBar` + panel switcher | `tab_changed(tab: int)`. |
| `radioGroup` / `radio` | `VBoxContainer`/`HBoxContainer` + `ButtonGroup` resource shared across `CheckBox`/`Button` items | `ButtonGroup.pressed(button)`. |
| `select` | `OptionButton` | `item_selected(index: int)` + `PopupMenu` theme. |
| `dropdownMenu` / `popover` / `tooltip` / `hoverCard` | `MenuButton` / `PopupPanel` / custom `Control._make_custom_tooltip()` | `PopupPanel` opens at trigger rect; `about_to_popup`/`popup_hide`. |
| `dialog` | `Window` or `PopupPanel` (with dim backdrop `ColorRect`) or `AcceptDialog` | `close_requested`, `confirmed`. |
| `collapsible` / `accordion` | `VBoxContainer` with toggle `Button` header + `visible` content `Control` | Script toggles content visibility (or tweens height). |

**Transitions & Motion:**
- Behaviour transitions (`packages/scene-graph/src/behaviours/transition.ts`, duration + easing) map to `create_tween().set_trans(Tween.TRANS_CUBIC).set_ease(...)` (and `Tween.TRANS_SPRING` in Godot 4.1+, [Tween docs](https://docs.godotengine.org/en/stable/classes/class_tween.html)).
- Keyframe timelines (`SceneNode.keyframeTracks` / `timeline`) map cleanly to an `AnimationPlayer` node with inline `Animation` `[sub_resource]`s in `.tscn` (animating `position`, `rotation`, `scale`, `modulate`).

### 3.7 Design Tokens / Variables & Theme Modes

- OpenPencil's `VariableCollection` + modes (`Light`, `Dark`, etc.) can be exported to:
  1. **One `Theme` `.tres` per mode** (e.g., `theme_light.tres`, `theme_dark.tres`), with `theme_type_variation` entries per component variant (e.g., `PrimaryButton`, `SecondaryButton`, `DangerButton`) ([Theme docs](https://docs.godotengine.org/en/stable/classes/class_theme.html)).
  2. **A `tokens.gd` autoload / `Resource` class** holding typed `Color` / `float` / `int` constants per mode for values Godot's `Theme` cannot bind directly (e.g., `StyleBoxFlat.bg_color` cannot reference a `Theme` color token by name in `.tres` — unlike CSS `var(--color-primary)`, each `StyleBoxFlat` bakes its `Color` value!).
- **Runtime mode switching:** Swapping `get_tree().root.theme = preload("res://themes/theme_dark.tres")` instantly updates all controls using `theme_type_variation`s. This is a major advantage of emitting `Theme` `.tres` + `theme_type_variation` over per-node `theme_override_*`!

---

## 4. Architectural Options & OpenPencil Package Boundaries

Per `AGENTS.md` (Package boundaries) and `packages/dom-css/AGENTS.md`:
- `packages/dom-css` owns **DOM, CSS, HTML, JSX, and Tailwind projection** and depends only on `@open-pencil/scene-graph` and `@open-pencil/emit`. Putting Godot `.tscn`/`.tres`/`.gd` generation inside `packages/dom-css` would violate package ownership and pull CSS projection (`StateStyles` with `DesignStyleDeclaration`) into a target that does not use CSS.
- **Recommended architecture: a new dedicated package `packages/godot` (`@open-pencil/godot`)**:
  - **Dependencies:** `@open-pencil/scene-graph` and `@open-pencil/std` only (framework-neutral, browser-safe — runs in both the browser Code panel and Node/Bun CLI).
  - **Shared behaviour metadata:** Move or extract the pure SceneGraph behaviour helpers currently in `packages/dom-css` (`behaviourArgs` from `packages/dom-css/src/behaviours/args.ts`, `ownerVariants` from `packages/dom-css/src/behaviours/states/model.ts`, `drawsAsMain` from `packages/dom-css/src/export/components/drawn.ts`, `shownText` from `packages/dom-css/src/export/components/references.ts`) into `@open-pencil/scene-graph/behaviours` (or `@open-pencil/scene-graph/components`), so both `@open-pencil/dom-css` and `@open-pencil/godot` share one canonical implementation without cross-package coupling.
  - **Direct SceneGraph → Godot IR:** Instead of projecting `SceneNode` → CSS → Godot (which loses Figma semantics like `layoutSizingHorizontal`, `independentCorners`, and `strokeAlign`), `packages/godot` should project `SceneNode` → `GodotSceneIR` directly, then serialize:
    - `tscn.ts` — deterministic `.tscn` serializer (`[gd_scene]`, `[ext_resource]`, `[sub_resource]`, `[node]`, `[editable]`)
    - `tres.ts` — `.tres` serializer for `Theme`, `StyleBoxFlat`, `LabelSettings`, `FontVariation`
    - `gdscript.ts` — GDScript 2.0 (`@tool`, `class_name`, `@export`, signals, variant switcher) generator
    - `layout.ts` — `SceneNode` auto layout & constraints → `Control`/`Container` + `size_flags`
    - `style.ts` — `Fill`/`Stroke`/`Effect`/corners → `StyleBoxFlat` / `GradientTexture2D` + export warnings for unsupported effects
    - `behaviours.ts` — `Behaviour` → Godot native controls (`Button`, `LineEdit`, `CheckBox`, `HSlider`, `PopupPanel`, etc.)
    - `tokens.ts` — `VariableCollection` + modes → `Theme` `.tres` + `theme_type_variation`s
    - `svg` / asset hook — takes an injected `exportVectorSVG` / `vectorElement` option (same pattern as `packages/dom-css` takes `vectorElement` from `@open-pencil/core/io`) so `packages/godot` never depends on `@open-pencil/core` or CanvasKit.

### Integration Points in OpenPencil

1. **App Code Panel (`src/app/code/` & `src/components/CodePanel.vue`)**
   - Add `'godot'` to `CodeSource` (`src/app/code/templates.ts` L4), `sourceOptions` (`src/components/CodePanel.vue` L150–158), and `readOnly` (L164).
   - In `src/app/code/generated.ts`, route `source === 'godot'` to `layerGodotComponents(graph, nodeIds, ...)` from `@open-pencil/godot`, rendering `.tscn` + `.gd` + `.tres` in `componentFiles()` with `# path` comment headers.
   - Hide the `CSS / Tailwind` segmented control when `source === 'godot'` (or offer a Godot option such as `Theme (.tres)` vs `Inline overrides`).

2. **CLI Export (`packages/cli/src/commands/export/`)**
   - **Single-node / single-scene:** Register a `godot` `IOFormatAdapter` in Core IO (returning primary `.tscn` + sidecar `assets` for `.gd`, `.tres`, `.svg`, `.png`), enabling `open-pencil export design.fig -f godot --node <id> -o button.tscn`.
   - **Multi-component project export (like Storybook):** Add a `godot` directory export mode beside `packages/cli/src/commands/export/storybook/` (`open-pencil export design.fig -f godot -o ./godot-project/ui/ --res-prefix res://ui --watch`) with atomic staging and manifest tracking so regenerating UI scenes never clobbers hand-written game scripts!

3. **MCP / Agent Tools (optional)**
   - Expose an `export_godot` tool (or extend export tools) so agents can generate Godot scenes directly from OpenPencil documents.

---

## 5. Key Risks, Limitations & Open Decisions

1. **Complex buttons with multi-node layouts:** Godot's `Button` only renders a single `text` and single `icon`. An OpenPencil `button` behaviour with an icon + two-line label + badge cannot be a plain `Button` with children without either (a) a `PanelContainer` + `HBoxContainer` with an invisible `Button` overlay (`flat = true`, `anchors_preset = PRESET_FULL_RECT`) driving hover/pressed states via script, or (b) detecting simple icon+label buttons and emitting a native `Button`.
2. **Design-to-engine round-tripping / user code preservation:** Game developers add game logic to UI scenes. Overwriting `.gd` or `.tscn` on re-export will destroy hand-written code unless we use either **scene inheritance** (`[gd_scene load_steps=...]` inheriting a generated `*_base.tscn`), **manifest-tracked safe overwrite** (as Storybook export does in `packages/cli/src/commands/export/storybook/index.ts`), or **generated view scripts** separate from controller scripts.
3. **Visual fidelity warnings:** Effects Godot's `StyleBoxFlat` cannot natively draw (multiple fills, inner shadows, corner smoothing, backdrop blur without shader, dashed borders, arbitrary blend modes) must surface structured warnings (like `ExportEffectWarning` in `packages/core/src/io/types.ts` L114) rather than silently dropping visuals.
4. **Testing & visual verification:** Because `.tscn` / `.gd` are text formats, unit tests can validate syntax and structure in Bun, and CI/local verification can optionally run `godot --headless --quit` (checking for `SCRIPT ERROR` / parse errors, following the same headless validation pattern used in Godot 4 CI).

---

## 6. Recommended Phased Roadmap

### Phase 1 — MVP: Static Layout, Styling & Code Panel Preview (`packages/godot`)
- Create `packages/godot` (`@open-pencil/godot`) with `.tscn` + inline `StyleBoxFlat` / `LabelSettings` serializers.
- Support frames, auto layout (`HBoxContainer`, `VBoxContainer`, `MarginContainer`, `PanelContainer`, `HFlowContainer`, `GridContainer`), constraints/anchors, solid fills, uniform strokes, independent corner radii, drop shadows, plain `Label` + `RichTextLabel` (BBCode), and `TextureRect` for images/SVGs.
- Emit structured warnings for unsupported effects/blend modes.
- Wire `'godot'` into the App Code panel (`src/app/code/generated.ts`, `CodePanel.vue`) as a read-only preview target.

### Phase 2 — Reusable Components, Variants, Instances & CLI Export
- Extract shared SceneGraph behaviour/component helpers (`behaviourArgs`, `ownerVariants`, `drawsAsMain`, `shownText`) from `packages/dom-css` into `@open-pencil/scene-graph`.
- Generate `@tool` `.gd` scripts for `COMPONENT` / `COMPONENT_SET` with `@export` props (`TEXT`, `BOOLEAN`, `VARIANT`) and live editor updates.
- Support nested `INSTANCE` → `instance=ExtResource("...")` sub-scenes with property overrides.
- Add `open-pencil export -f godot` CLI command with `--res-prefix`, asset extraction (`.svg`, `.png`, `.ttf`), manifest-safe directory sync, and `--watch`.

### Phase 3 — Design Tokens (`Theme` `.tres`) & Behaviours
- Generate `Theme` `.tres` per variable mode (`Light`/`Dark`) + `theme_type_variation`s + `tokens.gd` for non-Theme tokens.
- Map core `BEHAVIOUR_KINDS` (`button`, `toggle`, `checkbox`, `switch`, `textField`, `textarea`, `numberField`, `slider`, `progress`, `tabs`, `select`, `dialog`, `popover`) to Godot controls + signals + interaction state `StyleBox`es (`normal`/`hover`/`pressed`/`disabled`/`focus`).

### Phase 4 — Motion, Shaders & Polish
- Emit `Tween` transitions for `behaviour.transition` and `AnimationPlayer` resources for `keyframeTracks`.
- Emit optional `.gdshader` (`canvas_item`) for `BACKGROUND_BLUR` (`hint_screen_texture`), rounded gradients, and shader fills.
- Add headless `godot --headless` smoke test in CI (optional) to guarantee zero parse/script errors on generated fixture scenes.

---

## Primary Sources Cited

### OpenPencil Codebase
- `AGENTS.md` — workspace map, package boundaries, conventions
- `packages/scene-graph/AGENTS.md`, `packages/scene-graph/src/types.ts` (L242–412, L812–1200), `packages/scene-graph/src/behaviours/kinds.ts` (L1–308)
- `packages/docs/development/behaviours-and-preview.md` (L1–70)
- `packages/dom-css/AGENTS.md`, `packages/dom-css/src/behaviours/args.ts` (L1–97), `packages/dom-css/src/behaviours/states/types.ts` (L1–78), `packages/dom-css/src/behaviours/states/model.ts` (L1–120)
- `packages/dom-css/src/export/components/model.ts` (L1–578), `layers.ts` (L1–121), `properties.ts` (L1–175), `styling.ts` (L1–31), `drawn.ts` (L1–77), `references.ts` (L1–229), `shaders.ts` (L1–123), `motion.ts` (L1–163), `vue/index.ts` (L1–80)
- `packages/core/AGENTS.md`, `packages/core/src/io/registry.ts` (L1–80), `packages/core/src/io/types.ts` (L1–171)
- `src/app/code/templates.ts` (L1–23), `src/app/code/generated.ts` (L1–63), `src/app/code/styling.ts` (L1–25), `src/components/CodePanel.vue` (L1–180)
- `packages/cli/src/commands/export/index.ts` (L1–393), `packages/cli/src/commands/export/storybook/index.ts` (L1–354)

### Official Godot 4 Documentation (`docs.godotengine.org`)
- TSCN file format: https://docs.godotengine.org/en/stable/contributing/development/file_formats/tscn.html
- `Control` class reference: https://docs.godotengine.org/en/stable/classes/class_control.html
- `StyleBoxFlat` class reference: https://docs.godotengine.org/en/stable/classes/class_styleboxflat.html
- `Theme` class reference & GUI skinning: https://docs.godotengine.org/en/stable/classes/class_theme.html
- `Button` class reference: https://docs.godotengine.org/en/stable/classes/class_button.html
- `LabelSettings` class reference: https://docs.godotengine.org/en/stable/classes/class_labelsettings.html
- `FontVariation` class reference: https://docs.godotengine.org/en/stable/classes/class_fontvariation.html
- `RichTextLabel` BBCode reference: https://docs.godotengine.org/en/stable/tutorials/ui/bbcode_in_richtextlabel.html
- `TextureRect` & Importing images (SVG/ThorVG): https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html, https://docs.godotengine.org/en/stable/classes/class_texturerect.html
- `GradientTexture2D` & `CanvasItemMaterial`: https://docs.godotengine.org/en/stable/classes/class_gradienttexture2d.html, https://docs.godotengine.org/en/stable/classes/class_canvasitemmaterial.html
- `CanvasItem` shaders: https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/canvas_item_shader.html
- Running code in the editor (`@tool`) & GDScript exports: https://docs.godotengine.org/en/stable/tutorials/plugins/running_code_in_the_editor.html, https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html
- `Tween` class reference: https://docs.godotengine.org/en/stable/classes/class_tween.html
