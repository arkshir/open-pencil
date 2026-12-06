# Primary-Source Research: Generating Godot 4 Components from OpenPencil Designs

**Date:** 2026-12-05
**Repository HEAD audited:** `28d96db99` (`/Users/vk/repos/open-pencil`)
**Godot primary source audited:** `godotengine/godot` `master` (`4.8.0-rc` / `4.8-rc2`, HEAD `5ba7e0ac4`, plus diffs since `4.7-stable` `5b4e0cb0f` and cross-checks against `4.4-stable`–`4.7.2-stable`), `docs.godotengine.org/en/latest/` (Godot 4.8), and `docs.godotengine.org/en/stable/` (Godot 4.7).

**Executive Verdict:** **Highly feasible and architecturally clean.** OpenPencil's framework-neutral `SceneGraph`, variable modes, rich text, component properties, slots, and Reka-modeled `Behaviour` contracts map cleanly to a new browser-safe package **`packages/godot` (`@open-pencil/godot`)** that projects `SceneGraph` directly to a `GodotSceneIR` and emits deterministic `.tscn`, `.tres`, `.gd`, and optional `.gdshader` files. Integrating `@open-pencil/godot` into Core's unified `layerCode()` pipeline (`packages/core/src/io/code.ts`) immediately unlocks the App Code panel, CLI `open-pencil export -f godot`, and MCP `export_code` tool in one architecture—while a separate directory sync mode (modeled on `packages/cli/src/commands/export/storybook/`) handles multi-component Godot UI libraries with manifest safety and `--watch`.

The primary engineering challenges are **exact Godot 4 serialization pitfalls** (several of which contradict informal guides, such as `FontVariation.variation_opentype` silently ignoring `"wght"` string keys—still true in 4.8—and `ResourceUID` using base-34 rather than base-36), **version-gated UI features across Godot 4.4–4.8**, **visual/layout fidelity gaps** (multi-fill/shadow, dashed borders, rounded clipping, `SPACE_BETWEEN`, compound button children), and **preserving user-authored game code on re-export**.

---

## 1. Current Godot 4 Baseline (4.8 Target) & Version-Gated UI Features

Verified directly against `godotengine/godot` (`master` @ `5ba7e0ac4`, `version.py`: `4.8.0-rc`), `godotengine/godot-builds` releases, and `godotengine/godot` tags (`https://github.com/godotengine/godot/releases`):

| Branch | Latest Tag / Build | Release Date | Notes |
| --- | --- | --- | --- |
| **4.8 (target baseline, RC)** | **`4.8-rc2`** (`master` `5ba7e0ac4`) | 2026-12-04 | `version.py` reports `4.8.0-rc`; `docs.godotengine.org/en/latest/` tracks 4.8 |
| 4.7 (current stable) | `4.7.2-stable` | 2026-08-18 | `4.7-stable` released 2026-06-18; `docs.godotengine.org/en/stable/` tracks 4.7 |
| 4.6 | `4.6.3-stable` | 2026-05-20 | `4.6-stable` released 2026-01-26 |
| 4.5 | `4.5.2-stable` | 2026-03-19 | `4.5-stable` released 2025-09-15 |
| 4.4 | `4.4.1-stable` | 2025-03-26 | `4.4-stable` released 2025-03-03 |

### Version-Gated UI Features (Verified Across `4.0-stable`–`4.8.0-rc` Source)

| Feature | Introduced | Primary Source (`godotengine/godot`) | Impact on OpenPencil → Godot Codegen |
| --- | --- | --- | --- |
| `Tween.TRANS_SPRING` | **4.1** | `scene/animation/tween.h:96`, `scene/animation/easing_equations.h:417-423` (absent in `4.0-stable`, present in `4.1-stable`) | Single hardcoded trig curve; no configurable stiffness/damping/mass (unchanged in 4.8). |
| `.uid` sidecar files & `ResourceUID::ensure_path` | **4.4** | `core/io/resource_loader.cpp:1428-1440`, `editor/file_system/editor_file_system.cpp:944-950, 1384-1395` | Non-custom-UID files (`.gd`, `.gdshader`) receive `.uid` sidecars in editor; `.tscn`/`.tres` embed `uid="..."` in headers. |
| `FoldableContainer` & `FoldableGroup` | **4.5** | `scene/gui/foldable_container.h` (404 in `4.4-stable`, 200 in `4.5-stable`), [FoldableContainer](https://docs.godotengine.org/en/latest/classes/class_foldablecontainer.html) | Native node for `collapsible` and `accordion` (via shared `FoldableGroup`), replacing custom `VBoxContainer` scripts. |
| `DPITexture` | **4.5** | `scene/resources/dpi_texture.h` (404 in `4.4-stable`, 200 in `4.5-stable`), [DPITexture](https://docs.godotengine.org/en/stable/classes/class_dpitexture.html) | Auto-re-rasterizing SVG texture for crisp HiDPI / `canvas_items` icons and runtime `color_map` tinting. |
| AccessKit `accessibility_*` properties & `FOCUS_ACCESSIBILITY` | **4.5** (Android in **4.8**) | `scene/gui/control.h:70, 303-310`, `doc/classes/Control.xml` diff `4.4`→`4.5`; Android support in `5bd82825f` | Maps dialog `title`/`description`, listing group `labelledBy`, and screen-reader labels natively (`accessibility_name`, `accessibility_description`, `accessibility_live`, `accessibility_labeled_by_nodes`, `accessibility_described_by_nodes`, `accessibility_controls_nodes`). |
| `Control.focus_behavior_recursive` / `mouse_behavior_recursive` | **4.5** | `scene/gui/control.h:73-77, 95-99`, `doc/classes/Control.xml` diff `4.4`→`4.5` | Simplifies disabling pointer/focus across compound control subtrees. |
| `LabelSettings.stacked_outline_count` / `stacked_shadow_count` | **4.5** (array syntax doc'd 4.7) | `scene/resources/label_settings.h:68-74`, `doc/classes/LabelSettings.xml` | Native support for multiple text strokes and multiple drop shadows on `Label`. |
| `Control.pivot_offset_ratio` | **4.6** | `scene/gui/control.h:236`, `scene/gui/control.cpp:1695-1698` (absent in `4.5-stable`, present in `4.6-stable`) | `Vector2(0.5, 0.5)` keeps rotation/scale pivot centered automatically on resize (`pivot_offset + pivot_offset_ratio * size`) without a `resized` script. |
| `load_steps` removed from `.tscn`/`.tres`; `[node ... unique_id=...]` added | **4.6** | `scene/resources/resource_format_text.cpp:429-449, 1800-1820, 2046-2048` (9 refs in `4.5-stable`, 0 in `4.6-stable`) | Simpler headers (`[gd_scene format=3]`); missing `load_steps` also parses cleanly in 4.4/4.5 (`4.4-stable` L1128–1132 defaults `resources_total = 0`). |
| `ScrollContainer.scroll_hint_mode` / `tile_scroll_hint` | **4.6** | `scene/gui/scroll_container.h:52`, `doc/classes/ScrollContainer.xml` | Native scroll-overflow visual hints. |
| **`Control.custom_maximum_size` & `propagate_maximum_size`** | **4.7** (layout fixes in **4.8**) | `scene/gui/control.h:282`, `doc/classes/Control.xml`; 4.8 fixes `02d671b3d`, `0ba632d51`, `04e5ca390`, `1682361a5` | **Closes historic Godot max-width/max-height gap.** Directly maps OpenPencil `maxWidth`/`maxHeight` (`-1` = unbounded axis, e.g. `Vector2(400, -1)`). 4.8 fixes `Label` autowrapping with max size and `BoxContainer` cross-axis/desired-size measurement. |
| **`Control` Offset Transforms (`offset_transform_*`)** | **4.7** | `scene/gui/control.h:244, 674-690`, `doc/classes/Control.xml` | Visual-only (or input-affecting) translation, rotation, and scale on top of `Container` layout—solves animating `motion/translationX/Y`, `rotation`, `scaleX/Y` inside `BoxContainer` without fighting container layout. |
| **`GradientTexture2D.FILL_CONIC`** | **4.7** | `scene/resources/gradient_texture.h:77-82` (absent in `4.6-stable`, present in `4.7-stable`) | Native support for `GRADIENT_ANGULAR` without a custom shader (when unclipped or rectangular). |
| `Container.accessibility_region` & `CanvasItem.oversampling_with_scale` | **4.7** | `doc/classes/Container.xml`, `scene/main/canvas_item.h:81-84` | Region semantics and automatic scale-aware oversampling. |
| `FontVariation.palette_index` / `palette_custom_colors` | **4.7** | `scene/resources/font.h:435-436`, `scene/resources/font.cpp:2956-2958` | COLR/CPAL color font palette overrides. |
| **`Control.SIZE_MAXIMIZE` (`16`)** | **4.8** | `14dd3c714`: `scene/gui/control.h:85`, `scene/gui/container.cpp:104-110`, `scene/gui/box_container.cpp:95-106, 336-342`, [Control](https://docs.godotengine.org/en/latest/classes/class_control.html) | New `SizeFlags` bitfield (`16`) telling a parent `Container` to use `custom_maximum_size` in minimum-size computation and prioritize stretching—cleanly models Figma `FILL` + `maxWidth`/`maxHeight` inside `HUG` containers. |
| **`BoxContainer.reverse_sort`** | **4.8** | `e0a18ffc7`: `scene/gui/box_container.h:53, 74-75`, `scene/gui/box_container.cpp:231`, [BoxContainer](https://docs.godotengine.org/en/latest/classes/class_boxcontainer.html) | Reverses child layout order while respecting RTL (`(rtl && !vertical) != reverse_sort`). Enables `itemReverseZIndex: true` ("First on top") via reversed tree order + `reverse_sort = true` without `z_index` hacks! |
| **`Theme` Sound Items (`DATA_TYPE_SOUND`) & `Control.play_theme_sound()`** | **4.8** | `95f99f958`, `041408851`: `scene/resources/theme.h:65, 213-223`, `scene/resources/theme.cpp:58-59, 174-179`, `scene/gui/control.h:753`, [Theme](https://docs.godotengine.org/en/latest/classes/class_theme.html) | New `<Type>/sounds/<name> = ExtResource(...)` `.tres` theme item type with built-in playback across `BaseButton`, `LineEdit`, `TextEdit`, `SpinBox`, `Slider`, `TabBar`, `FoldableContainer`, `PopupMenu`. |
| **`TabBar.tab_sizing` / `TabContainer.tab_sizing`** | **4.8** | `ac5d2eb75`: `scene/gui/tab_bar.h:65-71, 123`, `scene/gui/tab_container.h:181-182`, [TabBar](https://docs.godotengine.org/en/latest/classes/class_tabbar.html) | Native `SizingMode` enum (`0` `FIT_CONTENT`, `1` `UNIFORM`, `2` `JUSTIFY`, `3` `EXPAND`) for equal-width and full-width tab bars without custom scripts. |
| **`Label` / `RichTextLabel` `resize_font_to_fit`** | **4.8** | `825c4fe1c`: `scene/gui/label.h:81-84`, `scene/gui/rich_text_label.h:768-771`, [Label](https://docs.godotengine.org/en/latest/classes/class_label.html), [RichTextLabel](https://docs.godotengine.org/en/latest/classes/class_richtextlabel.html) | Auto-scales font size between `minimum_font_size` and `maximum_font_size` to fit the node rect (and proportionally scales `[font_size]` BBCode spans). |
| **Control Icon/Hit/Margin Polish (`click_margin`, `scrollbar_margin_*`, `icon_max_width`, `grabber_max_size`, `SpinBox.format`, `PopupMenu` indeterminate)** | **4.8** | `81007a82f` (`base_button.h:49-51`), `290ff5adc` (`scroll_container.h:108-111`), `16896909e` & `18a86e388` (`spin_box.h:79, 97`), `0fb88667e` (`slider.h:79-81`), `1a0d5d8c9` (`foldable_container.h:88`), `78ec39f8f` (`popup_menu.h:80, 222-223`) | Native hit-target padding on `BaseButton`, per-side `ScrollContainer` scrollbar margins, custom icon clamping on `SpinBox`/`Slider`/`FoldableContainer`, `SpinBox.format` (deprecating `prefix`/`suffix`), and indeterminate `PopupMenu` checkable items. |
| **`Animation.INTERPOLATION_MAKIMA` (`5`) / `_ANGLE` (`6`)** | **4.8** | `587f3b231`: `scene/resources/animation.h:62-69`, [Animation](https://docs.godotengine.org/en/latest/classes/class_animation.html) | Modified Akima spline interpolation on `Animation` value tracks (reduces cubic overshoot). |
| **GDScript 4.8 (`@export_enum` `StringName`, `ONREADY_WITH_CAST`, no string comments) & `PackedScene` inherited `NodePath` deferral** | **4.8** | `1e5e3c7ee` (`@GDScript.xml:410`), `a38846d38` (`gdscript_linter.cpp:83-97`), `4e7388953`, `d952ac856` (`packed_scene.cpp:226, 304`) | `@export_enum` accepts `StringName`; `@onready var x = %N as T` now triggers `ONREADY_WITH_CAST` warning (emit typed `@onready var x: T = %N`); standalone string comments are disallowed; inherited scene `NodePath`s resolve reliably. |
| **`RichTextLabel.resource_access_flags`, Adjacent-Span Shaping, Balloon Focus, ThorVG `1.1.3`** | **4.8** | `6969b0011` (`rich_text_label.h:142-148`), `f94be4b0c` (`text_server_adv.cpp:7076-7088`), `d5f5ac61b` (`control.h:176-179`), `edc166b0e` (`thirdparty/thorvg/inc/config.h`) | BBCode path sandboxing (default `res://` + `user://`), proper kerning/ligatures across adjacent colored spans, improved automatic gamepad/keyboard focus navigation, updated SVG rasterizer (`1.1.3`). |

### Recommended Target Version & Fallback Policy

- **Recommended baseline floor: Godot `4.5+`**, with an explicit generator option `targetVersion: '4.4' | '4.5' | '4.6' | '4.7' | '4.8'` defaulting to **`'4.8'`** (current RC `4.8-rc2` / upcoming stable target).
- **Why `4.5+` floor, `4.8` default:**
  - `4.5+` gives `FoldableContainer`, `DPITexture`, AccessKit `accessibility_*`, and `LabelSettings` stacked shadows/outlines.
  - `4.7+` unlocks `custom_maximum_size` (exact `maxWidth`/`maxHeight`), `offset_transform_*` (container-safe motion), `pivot_offset_ratio` (4.6+), and `GradientTexture2D.FILL_CONIC` (angular gradients).
  - **`4.8` target baseline** adds `SIZE_MAXIMIZE` + `desired_size`/`Label` max-size layout fixes, `BoxContainer.reverse_sort` (clean `itemReverseZIndex`), `TabBar`/`TabContainer` `tab_sizing`, `BaseButton` `click_margin`, `ScrollContainer` `scrollbar_margin_*`, `Slider` `grabber_max_size`, `SpinBox.format` + `icon_max_width`, `FoldableContainer` `icon_max_width`, `Label`/`RichTextLabel` `resize_font_to_fit`, `Theme` sound items, `Animation.INTERPOLATION_MAKIMA`, `PackedScene` inherited-scene `NodePath` deferral, and `@export_enum` `StringName` support.
- **Exact degradation matrix when targeting older versions:**
  - **`4.7`:** Drop `SIZE_MAXIMIZE` (`16`), `BoxContainer.reverse_sort` (fall back to descending `z_index` for `itemReverseZIndex`), `tab_sizing`, `click_margin`, `scrollbar_margin_*`, `grabber_max_size`, `SpinBox.format` (use `prefix`/`suffix`), `icon_max_width` on `SpinBox`/`FoldableContainer`, `resize_font_to_fit`, `Theme` `sounds`, `INTERPOLATION_MAKIMA`, and `StringName` `@export_enum` (use `String`).
  - **`4.6`:** Additionally drop `custom_maximum_size`, `offset_transform_*` (fall back to wrapper `Control` + script or warn), and `FILL_CONIC` (warn / `.gdshader`).
  - **`4.5`:** Additionally replace `pivot_offset_ratio = Vector2(0.5, 0.5)` with static `pivot_offset = Vector2(w / 2, h / 2)` + optional `resized` hook in `@tool` script.
  - **`4.4`:** Additionally omit `accessibility_*` properties, replace `FoldableContainer` with `VBoxContainer` + toggle `Button` script, and use standard `CompressedTexture2D` SVG imports instead of `DPITexture`.

---

## 2. OpenPencil Codebase Audit (HEAD `28d96db99`)

### 2.1 `@open-pencil/scene-graph` Capabilities & Exact Gaps

Audited from `packages/scene-graph/AGENTS.md`, `packages/scene-graph/package.json`, and source modules:

- **Core node model (`packages/scene-graph/src/types.ts`):**
  - `NodeType` (L138–170): 24 node types (`CANVAS`, `FRAME`, `RECTANGLE`, `ROUNDED_RECTANGLE`, `ELLIPSE`, `TEXT`, `LINE`, `STAR`, `POLYGON`, `VECTOR`, `BOOLEAN_OPERATION`, `GROUP`, `SECTION`, `COMPONENT`, `COMPONENT_SET`, `INSTANCE`, plus board/slide/spec/code types).
  - `Fill` (L172–271) & `Stroke extends Fill` (L311–317): 10 `FillType`s (`SOLID`, `GRADIENT_LINEAR`, `GRADIENT_RADIAL`, `GRADIENT_ANGULAR`, `GRADIENT_DIAMOND`, `IMAGE`, `VIDEO`, `PATTERN`, `NOISE`, `CUSTOM`), 20 `BlendMode`s (L183–202), `ImageScaleMode` (`FILL | FIT | CROP | TILE`, L203), `ImageFilters` (L232–240), `Stroke.align` (`INSIDE | CENTER | OUTSIDE`), `dashPattern`, `independentStrokeWeights` (`borderTop/Right/Bottom/LeftWeight`, L939–943).
  - `Effect` (L384–412): 9 types (`DROP_SHADOW`, `INNER_SHADOW`, `LAYER_BLUR`, `BACKGROUND_BLUR`, `FOREGROUND_BLUR`, `GLASS`, `NOISE`, `TEXTURE`, `SHADER`), plus `ProgressiveBlur` (L338–342).
  - **Layout fields (`SceneNode` L905–997):** `horizontalConstraint`, `verticalConstraint` (`MIN | CENTER | MAX | STRETCH | SCALE`), `layoutMode` (`NONE | HORIZONTAL | VERTICAL | GRID`), `layoutDirection` (`AUTO | LTR | RTL`), `layoutWrap` (`NO_WRAP | WRAP`), `primaryAxisAlign` (`MIN | CENTER | MAX | SPACE_BETWEEN`), `counterAxisAlign` (`MIN | CENTER | MAX | STRETCH | BASELINE`), `primaryAxisSizing` / `counterAxisSizing` (`FIXED | HUG`), `itemSpacing`, `counterAxisSpacing`, `paddingTop/Right/Bottom/Left`, `layoutPositioning` (`AUTO | ABSOLUTE`), `layoutGrow`, `layoutAlignSelf`, `minWidth`/`maxWidth`/`minHeight`/`maxHeight`, `targetAspectRatio`, `gridTemplateColumns`/`Rows`, `gridColumnGap`/`RowGap`, `gridPosition`, `counterAxisAlignContent`, `itemReverseZIndex`, `strokesIncludedInLayout`, `clipsContent` (L851).
  - **Explicit gap verified in codebase:** **`SceneNode` does NOT currently have an `overflowDirection` or scroll-behavior field** (confirmed via repo-wide search of `packages/scene-graph/src` and `packages/fig/src`). Only `clipsContent: boolean` exists today; `ScrollContainer` emission therefore cannot be inferred from `SceneNode` alone unless a scroll property/behaviour is explicitly added or configured (and per `AGENTS.md`, must never be inferred from layer names or child overflow heuristics).
- **Per-axis sizing (`packages/scene-graph/src/layout/sizing.ts`):** `layoutSizing(graph, node, axis)` (L63–69) and `layoutSizingInParent()` (L72–82) are the canonical way to compute `'FIXED' | 'HUG' | 'FILL'` along `'HORIZONTAL' | 'VERTICAL'`, plus `heldHugAxes()` (L204–224).
- **Text (`packages/scene-graph/src/text/`):** `lineHeightPixels`, `textLengthPixels`, `lineStepPixels`, `estimatedLineStep` (`lengths.ts:7-35`), `figmaTextAutoResize` (`auto-resize.ts:9-15`), `resolveNodeTextDirection` / `resolveNodeLayoutDirection` (`direction.ts:37-50`), `textListItems` (`lists.ts`), `TextParagraphStyle` (`types.ts:483-493`), `StyleRun` (`types.ts:573-577`), `FontVariation` & `FontFeature` (`types.ts:495-503`).
- **Components, variants, slots, instances:**
  - `ComponentPropertyType`: `'VARIANT' | 'TEXT' | 'BOOLEAN' | 'INSTANCE_SWAP' | 'SLOT'` (`types.ts:1101`).
  - `propertyOwner`, `componentPropertyDefinitions`, `findComponentPropertyTargets` (`components/properties.ts:23-94`).
  - `defaultVariant`, `variantDefaultValue`, `variantOptions`, `resolvedVariantDefinition` (`components/variants.ts:24-74`).
  - `exposableInstances`, `exposedInstances` (`components/exposure.ts:11-35`).
  - `slotPropertyId`, `ownsSlotContent`, `instanceSlotFrames` (`slots/frames.ts:6-48`).
  - `instanceMainComponent` (`instances/main-component.ts`), `InstanceOverrideState` (`instances/overrides.ts`).
- **Behaviours (`packages/scene-graph/src/behaviours/`):**
  - `BEHAVIOUR_KINDS` (22 kinds, `kinds.ts:2-25`), `OVERLAY_KINDS` (6 kinds, `kinds.ts:34-41`), `INTERACTION_STATES` (6 states: `rest`, `hover`, `pressed`, `focus`, `disabled`, `invalid`, `kinds.ts:53-60`), `BEHAVIOUR_CONTRACTS` (`kinds.ts:148-271`), `LISTING_PARTS` (`group | label | separator`, `kinds.ts:296`), `hasInvalidState`, `interactionStatesOf`, `listingPart`.
  - `readBehaviour`, `behaviourOwner`, `behaviourProperties`, `booleanBinding`, `partBinding`, `textBinding`, `numberSettings`, `missingBindings`, `recommendedBindings` (`model.ts:29-167`).
  - `listingEntries`, `listingFrame`, `groupLabel`, `readListingPart` (`listing.ts:12-142`).
  - `layerPath`, `findLayerByPath`, `hasBehaviour` (`layers.ts:7-53`).
  - `resolveTransition` (`transition.ts:23-29`).
- **Variables (`packages/scene-graph/src/variables/`):**
  - 6 `VariableType`s: `COLOR | FLOAT | STRING | BOOLEAN | EASING | TIMING` (`types.ts:1137`).
  - `VariableCollection` with ordered `modes`, `defaultModeId`, `modeAttribute` (`types.ts:1366-1391`).
  - `resolveVariable`, `resolveInModes`, `getNodeVariableModeId`, `collectionsResolving` (`variables/resolution.ts:17-95`).
  - `easingBezier`, `easingSpring`, `springPosition`, `springSettleTime`, `springBounce`, `bezierPosition` (`variables/easing.ts:51-281`).
- **Motion & Shaders:**
  - `KeyframeTrack`, `Keyframe`, `MotionTimeline` (`motion/types.ts:5-45`), `KEYABLE_FIELDS` (`x`, `y`, `rotation`, `scaleX`, `scaleY`, `width`, `height`, `opacity`, `cornerRadius`, `motion/keyable.ts:11-21`). Note `motion/rotation` turns **counterclockwise** (`node.rotation - track`, `motion/keyable.ts:43-44, 60-66`), whereas `SceneNode.rotation` is clockwise in screen coords (matching Godot `Control.rotation` in radians!).
  - `ShaderPreset` (`shaders/schema.ts:22-27`), `readIcon`, `isNamedIcon`, `readIconTint` (`icons/model.ts:7-58`).

### 2.2 File-by-File Audit of `@open-pencil/dom-css` (Extractability & Reuse)

Audited every file under `packages/dom-css/src/behaviours/` and `packages/dom-css/src/export/components/`:

| File (`packages/dom-css/src/...`) | Dependencies | Status | What It Owns / Extractability Plan |
| --- | --- | --- | --- |
| `behaviours/args.ts` | `@open-pencil/scene-graph` only | **100% pure SceneGraph** | `behaviourArgs()`, `FLAGS`, `isFlag`, `BooleanArg`, `BehaviourArgs` (L1–97). Extract directly to `@open-pencil/scene-graph/behaviours`. |
| `behaviours/controls.ts` | `@open-pencil/scene-graph` only | **100% pure SceneGraph** | `behaviourControls()`, `openedControls()`, `booleanOf()`, `ControlModel`, `ListingModel`, `OptionModel` (L1–323). Extract directly to `@open-pencil/scene-graph/behaviours`. |
| `behaviours/roles.ts` | `@open-pencil/scene-graph`, `./controls` | **100% pure SceneGraph** | `controlRoles()`, `groupOf()`, `ControlRole` (L1–73). Extract directly to `@open-pencil/scene-graph/behaviours`. |
| `behaviours/states/conditions.ts` | `@open-pencil/scene-graph`, `../args`, `StateCondition` | **100% pure SceneGraph** | `variantConditions()` (L86–114) computes semantic `StateCondition[]` for every variant. Extract with `StateCondition` type (rename/keep target-neutral `'checked'|'on'|'open'` or semantic boolean state). |
| `export/components/drawn.ts` | `@open-pencil/scene-graph`, `es-toolkit` | **100% pure SceneGraph** | `drawsAsMain()` (L71–77) compares `DRAWN` + `LAYOUT` fields + recursive children to decide whether an `INSTANCE` can reference its main component. Extract directly to `@open-pencil/scene-graph/instances` or `/components`. |
| `export/components/references.ts` (part) | `@open-pencil/scene-graph` | **Split: pure + DOM** | `ownerId()` (L84–87) and `shownText()` (L93–107) are 100% pure SceneGraph → extract to `@open-pencil/scene-graph/components`. `placementOnly()` (L56–78, CSS regex) and `referencedLayers()` (takes `StateElement`) stay in `dom-css`. |
| `behaviours/states/model.ts` (part) | `#dom-css/export/projection` | **Mostly DOM/CSS** | `ownerVariants()` (L117–120) is 4 lines of pure SceneGraph → extract to `@open-pencil/scene-graph/components`. `stateStyles()`, `difference()`, `settleCombined()`, `pruneCombined()` operate on `DesignStyleDeclaration` (CSS) and stay in `dom-css`. |
| `behaviours/states/layers.ts` (part) | `#dom-css/export/projection` | **Mostly DOM/CSS** | `layerKind()` (L46–55), `tabPanels()` (L86–94), and `visibilityBound()` (L100–111) are 100% pure SceneGraph → extract. `projectVariant()`, `mergeVariant()`, `stateElement()` operate on `DesignElement` and stay in `dom-css`. |
| `export/components/overlays/placement.ts` (part) | `@open-pencil/scene-graph`, `@open-pencil/emit` | **Split: pure + emit** | `placementOf()` (L76–106) and `placementByProperty()` (L124–150) are pure SceneGraph box geometry (computes `side`, `sideOffset`, `align` between trigger & content) → extract to `@open-pencil/scene-graph/behaviours`. `placementAttributes()` (L158–208) uses `@open-pencil/emit` → stays in `dom-css`. |
| `export/storybook/names.ts` (part) | `es-toolkit/string` | **Pure helper** | `claimName()` (L7–16) and `identifierName()` (L25–28) are pure identifier helpers (can move to `@open-pencil/std` or stay small/shared). `storyId()` / `fileTags()` are Storybook-specific. |
| `export/components/properties.ts` | `StateElement[]` + `findLayerByPath` | **Partially coupled** | `booleanProps()`, `slotProps()`, `textProps()` read `behaviourProperties()` and `findLayerByPath(graph, variant.id, path)`, only taking `StateElement[]` for layer keys; easily generalized over `{ key: string }` or reimplemented cleanly on `GodotSceneIR`. |
| `export/components/model.ts` | `StateStyles` + `StateElement` | **DOM/CSS-coupled** | Orchestrates `ComponentModel` (L490–583) for 20 `GENERATED_KINDS` + 3 item kinds + `'plain'`. Helper patterns (`partPaths`, `variantProps`, `drawnFlags`, `valueModels`) serve as the blueprint for `packages/godot`, but `ComponentModel.styles` is CSS `StateStyles` and `ComponentModel.tree` assumes HTML tags/classes. |
| `export/components/styling.ts`, `tailwind-variants/*` | `tailwindcss`, `tailwind-variants`, `@open-pencil/emit` | **100% DOM/CSS** | `COMPONENT_STYLINGS = ['css', 'tailwind', 'tailwind-variants']` (L12). `tailwindVariants()` lifts variant props into `tv({ slots, variants, compoundVariants, defaultVariants })` while keeping interaction states (`hover:`, `active:`, `focus-visible:`, `data-[state=...]`) in slot classes. Conceptually analogous to Godot `Theme` `theme_type_variation` (variant props) + built-in control states (`normal`/`hover`/`pressed`/`focus`/`disabled`). |
| `behaviours/reset.ts`, `behaviours/transition.ts`, `behaviours/states/{css,tailwind,names}.ts`, `export/components/{buttons,fields,groups,layers,overlays/index,overlays/trigger,repeats,shaders,tree,react/*,vue/*}` | DOM/CSS/Reka/Radix/Motion/Shaders | **100% DOM/CSS** | Stays in `packages/dom-css`. |

### 2.3 OpenPencil Integration Points & Architectural Constraints

1. **Unified Code Generation Entry in Core (`packages/core/src/io/code.ts`):**
   - Today `CODE_FRAMEWORKS = ['vue', 'react', 'html'] as const` (L7) and `layerCode(graph, layerIds, { framework, styling }): Promise<CodeFile[]>` (L27–54) is the **single gateway** shared by all three surfaces:
     - **App Code Panel** (`src/app/code/generated.ts:44-56`): calls `layerCode()`, then concatenates multi-file results in `componentFiles()` (L27–36) with comment headers (`<!-- path -->`, `/* path */`, `// path`), and displays them read-only in `src/components/CodePanel.vue:150-174`.
     - **CLI Component Export** (`packages/cli/src/commands/export/components.ts:17, 72-125`): `COMPONENT_FORMATS = ['vue', 'react']` calls `layerCode()` in file mode or `rpc('tool', { name: 'export_code', ... })` in app mode, writing all returned `CodeFile[]` via `writeFileAtomic`.
     - **MCP / AI Tool** (`packages/core/src/tools/codegen/code.ts:23-65`): `export_code` takes `ids`, `framework: v.picklist(CODE_FRAMEWORKS)`, `styling` and calls `layerCode()`, returning text files verbatim and binary files as Base64 via `fromUint8Array`.
   - **CodeMirror note (`src/components/code-editor/CodeEditor.vue:111-124`):** Currently only imports `@codemirror/lang-html`, `@codemirror/lang-javascript`, and custom `specMarkdown()`. Displaying Godot `.tscn`/`.tres`/`.gd` in `CodePanel.vue` needs either plain-text / lightweight StreamLanguage mode (or `@codemirror/lang-python` / INI-like highlighting) without bloating the main bundle.
   - **CodePanel styling selector (`src/components/CodePanel.vue:545-553`):** Currently shows `CSS / Tailwind / Tailwind Variants` for any source except `'design-jsx'` and `'markdown'`. For `'godot'`, it should either hide the CSS segmented control or swap it to Godot-specific styling options (e.g. `Theme (.tres)` vs `Inline` overrides).
2. **Core IO Registry (`packages/core/src/io/registry.ts`, `types.ts`, `formats.ts`):**
   - `IOFormatAdapter` supports single primary output + `assets?: ExportAsset[]` (`types.ts:102-117`), which fits single-scene export (`.tscn` + sidecar `.gd`/`.tres`/assets).
   - **Vector/SVG injection (`packages/core/src/io/formats/html/vectors.ts:39-76`):** `packages/core` owns SVG rendering (`renderNodeSVGElement`, `withBooleanOutlines`) and injects a `vectorElement` callback into `@open-pencil/dom-css`. `@open-pencil/godot` MUST follow the exact same dependency inversion pattern (accepting an injected `exportVectorSVG` callback) so it never depends on `@open-pencil/core` or CanvasKit.
3. **Directory Sync Export with Manifest & `--watch` (`packages/cli/src/commands/export/storybook/index.ts`, `manifest.ts`):**
   - Storybook export writes into a project folder using:
     - Atomic staging directory `.openpencil-export-*` (`storybook/index.ts:206-220`)
     - Valibot-validated manifest `.openpencil-stories.json` (`storybook/manifest.ts:12-66`) with path traversal/symlink guards (`isGeneratedPath`, `refuseLinkedFolder`) that refuses to overwrite hand-written files and deletes removed components cleanly
     - Debounced folder watcher (`SAVE_SETTLE_MS = 200`, `storybook/index.ts:229-251, 285`)
   - A Godot project sync (`open-pencil export design.fig -f godot -o ./godot-project/ui --res-prefix res://ui --watch`) should reuse this exact manifest + atomic-staging pattern (adding `.tscn`, `.tres`, `.gd`, `.gdshader`, `.svg`, `.png`, `.ttf` — and importantly respecting `.uid` / `.import` files created by Godot without deleting them or treating them as conflicts!).
4. **Hard `AGENTS.md` Constraints Governing Implementation:**
   - **Package boundaries (`check:arch`, `check:packages`):** Every package exports each symbol from exactly one entry and never re-exports another package's names (`AGENTS.md`, `tools/checks/package-quality/src/checks/exports.ts`). Move shared helpers cleanly into `@open-pencil/scene-graph` (0.x direct move, no compatibility shims) and register the new package in `AGENTS.md` Map, `tsdown.config.ts`, `lint:structure`, and `tools/checks/package-quality`.
   - **Browser baseline (`src/app/shell/support/baseline.ts:19-50`):** `packages/godot` will run inside the browser Code panel, so its `tsconfig` `lib` MUST stay **`ES2023`** (no `Promise.withResolvers`, no Node built-ins in browser-imported entrypoints) and pass `compat/compat` (Chrome/Edge 111, Firefox 128, Safari/iOS 16.4).
   - **No heuristic intent inference (`AGENTS.md`):** *"Never infer intent from a document's contents, layer names, or counts."* Godot codegen must NEVER guess button structure, icon-vs-illustration, scrollable regions, or hover states from layer names or child counts—use explicit OpenPencil model fields (`Behaviour`, `ComponentPropertyReference`, `readIcon`, `readListingPart`, explicit export options).
   - **Standard tooling:** Valibot for any external config/manifest schemas (`<name>Schema` in `schema.ts`), `es-toolkit` for collection helpers, `@open-pencil/std/random` (never `Math.random()`), `js-base64` if Base64 needed, `@open-pencil/core/node/fs` `writeFileAtomic` in CLI, `agentfmt` in CLI.

---

## 3. Godot 4 File Formats & Engine Semantics (Verified from Godot 4.8.0-rc / 4.7.2-stable C++ Source)

### 3.1 `.tscn` and `.tres` Grammar & `ResourceUID`

Verified from `scene/resources/resource_format_text.h`, `scene/resources/resource_format_text.cpp`, `core/io/resource_uid.cpp`, `core/io/resource_loader.cpp`, and `core/variant/variant_parser.cpp` ([TSCN format docs](https://docs.godotengine.org/en/stable/engine_details/file_formats/tscn.html), [ResourceUID](https://docs.godotengine.org/en/stable/classes/class_resourceuid.html)):

1. **Header & `format` version (`resource_format_text.h:42-49`, `resource_format_text.cpp:1151-1191, 1800-1820`):**
   - `FORMAT_VERSION = 4` (adds base64-encoded large `PackedByteArray` and `PackedVector4Array`), `FORMAT_VERSION_COMPAT = 3` (used whenever those aren't present). **Unchanged in Godot 4.8:** an experimental scene-metadata/format bump (`554db51ec`, `e1caf1c71`) was reverted before `4.8-rc2` (`9212719be`, `de1183eb0`).
   - **Emit `format=3`** for universal Godot 4.0–4.8+ compatibility.
   - Scene header: `[gd_scene format=3]` (or `[gd_scene format=3 uid="uid://..."]`).
   - Resource header: `[gd_resource type="Theme" format=3]` (optional `script_class="..."` when attaching a global `class_name` script to a `Resource`).
   - **`load_steps` was removed in Godot 4.6** (`resource_format_text.cpp` has zero references in 4.6–4.8; progress is computed dynamically in `_count_resources()` L429–449). In 4.4 and 4.5, `load_steps` was already optional on read (`4.4-stable` `resource_format_text.cpp:1128-1132` defaults `resources_total = 0` when absent). **Omitting `load_steps` is valid in Godot 4.4–4.8.**
2. **`uid://` exact encoding & Godot 4.4+ `.uid` sidecar behavior:**
   - **Base-34 alphabet (`core/io/resource_uid.cpp:42-53`):** `a`–`y` (25 letters; **no `z`**) and `0`–`8` (9 digits; **no `9`**), encoding a 63-bit non-negative integer (`id & 0x7FFFFFFFFFFFFFFF`), max 13 characters (`uid://d4n4ub6itg400`). The comment at L42–43 confirms `'z'` and `'9'` are intentionally excluded for backward compatibility (GH-83843).
   - **When `.uid` sidecars are created (`core/io/resource_loader.cpp:1428-1440`, `editor_file_system.cpp:944-950, 1384-1395`):** `ResourceLoader::should_create_uid_file(path)` returns `!loader->has_custom_uid_support()`.
     - `.tscn` and `.tres` loaders have custom UID support (embedding `uid="..."` inside their header tag), so Godot does **not** create `.tscn.uid` / `.tres.uid` sidecars.
     - `.gd` and `.gdshader` files lack embedded UID headers, so Godot 4.4+ creates `.gd.uid` / `.gdshader.uid` sidecars during filesystem scan. Imported assets (`.png`, `.svg`, `.ttf`) store UIDs inside their `.import` files.
   - **`[ext_resource]` UID resolution (`resource_format_text.cpp:487-520`):**
     - Required fields: `type`, `path`, `id`. `uid` is **optional**.
     - If `uid` is present and not found in `ResourceUID` cache (or mismatches), Godot logs a warning (`ext_resource, invalid UID: ... - using text path instead`) and falls back to `path`.
     - If `uid` is **omitted**, Godot resolves `path="res://..."` cleanly with **zero warnings** and populates UIDs on first `godot --headless --import` or editor save.
     - **Recommendation:** Omit `uid="..."` on `[gd_scene]`, `[gd_resource]`, and `[ext_resource]` by default (or gate deterministic base-34 UID + `.gd.uid` generation behind an explicit `--generate-uids` flag when exporting a full standalone project). Never delete Godot-generated `.uid` or `.import` files during manifest-tracked re-export!
3. **Section syntax (`resource_format_text.cpp:1882-2152`):**
   - External resource: `[ext_resource type="Script" path="res://ui/app_button.gd" id="1_script"]` (relative paths without `://` also resolve relative to the `.tscn` file per L509–512, though `res://` is canonical).
   - Sub-resource: `[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_primary_normal"]` (must appear **before** any `[node]` or `[resource]` that references it via `SubResource("...")`).
   - Node: `[node name="Root" type="PanelContainer"]` (root has no `parent`); direct child of root uses `parent="."`; nested child uses `parent="Content"` or `parent="Content/Row"`.
     - Optional node attributes: `unique_id=<int32>` (Godot 4.6+, optional on read), `groups=["a", "b"]`, `index="0"`, `instance=ExtResource("2_icon")`, `owner="..."`, `node_paths=PackedStringArray(...)`.
     - Scene Unique Name is a **node property**, not a header attribute: `unique_name_in_owner = true` (`scene/main/node.cpp:1444`).
   - Connection: `[connection signal="pressed" from="HitTarget" to="." method="_on_hit_target_pressed"]` (optional `flags=...`, `unbinds=...`, `binds= [...]`).
   - Editable child instance: `[editable path="IconInstance"]` (L2150).
4. **Variant literal syntax (`core/variant/variant_parser.cpp:2039-2492`):**
   - `StringName`: `&"PrimaryButton"` (L2148–2152)
   - `NodePath`: `NodePath("Content/Label")` (L2153–2157)
   - `Color`: `Color(0.231373, 0.509804, 0.964706, 1)` (RGBA floats `0..1`, L2144–2147)
   - `Vector2` / `Vector2i` / `Rect2`: `Vector2(120, 40)`, `Vector2i(24, 24)`, `Rect2(0, 0, 120, 40)` (L2039–2050)
   - `PackedStringArray`: `PackedStringArray("a", "b")` (L2480–2492)
   - `ExtResource("id")` / `SubResource("id")`

### 3.2 `Theme` `.tres` Format, Precedence & Runtime Mode Switching

Verified from `scene/resources/theme.cpp:38-160, 1916-1918`, `scene/gui/control.cpp:324-368, 3701-3721`, `scene/theme/theme_owner.cpp:228-262` ([Theme docs](https://docs.godotengine.org/en/stable/classes/class_theme.html), [GUI skinning](https://docs.godotengine.org/en/stable/tutorials/ui/gui_skinning.html)):

- **Exact property path grammar inside `[resource]` (`theme.cpp:38-68, 114-160`):**
  - Top-level defaults (`theme.cpp:1916-1918`): `default_base_scale`, `default_font`, `default_font_size`.
  - Type variation base (`theme.cpp:58-59, 118-120`): `<VariationName>/base_type = &"Button"` (`Variant::STRING_NAME`).
  - Theme items (`theme.cpp:46-57`):
    - `<Type>/styles/<name> = SubResource("...")`
    - `<Type>/colors/<name> = Color(...)`
    - `<Type>/fonts/<name> = ExtResource("...")` (or `SubResource("...")`)
    - `<Type>/font_sizes/<name> = 14`
    - `<Type>/constants/<name> = 8`
    - `<Type>/icons/<name> = ExtResource("...")`
    - **`<Type>/sounds/<name> = ExtResource("...")` (Godot 4.8+, `95f99f958`, `theme.h:65`, `theme.cpp:58-59, 174-179`):** New `DATA_TYPE_SOUND` (`AudioStream`) theme item type played automatically on built-in UI events (`hover_sound`, `pressed_sound`, `focus_sound`, etc.) and callable from custom controls via `Control.play_theme_sound()` (`041408851`, `control.h:753`). Note: Godot 4.8 also rejects self-referential `base_type` variations (`1a306ae69`).
  - Control binding (`control.h:793-794`): `theme_type_variation = &"PrimaryButton"`.
- **Exact lookup precedence (`control.cpp:3707-3720`, `theme_owner.cpp:228-262`):**
  1. **Node's own `theme_override_*`** (`theme_override_styles/*`, `theme_override_colors/*`, `theme_override_fonts/*`, `theme_override_font_sizes/*`, `theme_override_constants/*`, `theme_override_icons/*`, plus `theme_override_sounds/*` in 4.8+) — **always wins**, even over runtime theme swaps!
  2. **Node's own `theme` resource** (checking `theme_type_variation` chain first, then class inheritance chain).
  3. **Nearest ancestor `Control` or `Window` `theme` resource** (walking up the tree; `get_tree().root` is a `Window`!).
  4. **Project custom theme** (`gui/theme/custom` in global `ThemeContext`).
  5. **Godot built-in default theme** (fallback).
- **Runtime variable-mode switching (e.g. Light / Dark) & the `StyleBoxFlat` token gap:**
  - Swapping `get_tree().root.theme = preload("res://ui/themes/theme_dark.tres")` (or setting `theme` on a subtree root `Control`) propagates `NOTIFICATION_THEME_CHANGED` to every descendant using `theme_type_variation`, **provided those controls do NOT hardcode `theme_override_*`**.
  - **Exact gap (unchanged in 4.8):** Unlike CSS `background: var(--color-primary)`, a `StyleBoxFlat` resource stores literal `Color(r, g, b, a)` values—it **cannot** reference a `Theme` color item dynamically.
  - **Solution:**
    1. Emit **one `Theme` `.tres` per variable mode** (`theme_light.tres`, `theme_dark.tres`), resolving each `StyleBoxFlat`'s colors and typography in that mode via `@open-pencil/scene-graph/variables` (`resolveInModes`), with one `theme_type_variation` per component variant (e.g., `AppButtonPrimary`, `AppButtonSecondary`).
    2. Emit a typed **`tokens.gd`** (a `Resource` or `class_name DesignTokens` static/mode dictionary) for non-Theme tokens (`FLOAT` spacing/radii, `TIMING`, `EASING`, `STRING`, `BOOLEAN`, and raw `Color` palettes) so game scripts and custom shaders can read tokens consistently.
    3. For controls with per-instance `variableModes` overrides (a Dark card inside a Light page), attach `theme = ExtResource("theme_dark")` directly on that subtree's root `Control`!

### 3.3 Layout & `Control` / `Container` Mapping

Verified from `scene/gui/control.h`, `scene/gui/control.cpp`, `scene/main/canvas_item.h`, `box_container.h`, `flow_container.h`, `grid_container.h`, `scroll_container.h`, `panel_container.h`, `margin_container.h`, `aspect_ratio_container.h`, `foldable_container.h`, `split_container.h`, `center_container.h` ([Control](https://docs.godotengine.org/en/stable/classes/class_control.html), [Containers](https://docs.godotengine.org/en/stable/tutorials/ui/gui_containers.html), [Size and anchors](https://docs.godotengine.org/en/stable/tutorials/ui/size_and_anchors.html)):

#### Exact `Control` Enum Integers (Serialized into `.tscn`)
- **`layout_mode` (`control.h:149-154`):** `0` = `LAYOUT_MODE_POSITION`, `1` = `LAYOUT_MODE_ANCHORS`, `2` = `LAYOUT_MODE_CONTAINER` (set automatically on children of `Container`), `3` = `LAYOUT_MODE_UNCONTROLLED`.
- **`anchors_preset` (`control.h:123-140`):** `0` Top-Left … `8` Center, `15` `PRESET_FULL_RECT`, `-1` Custom anchors.
- **`grow_horizontal` / `grow_vertical` (`control.h:60-64`):** `0` `BEGIN`, `1` `END`, `2` `BOTH`.
- **`size_flags_horizontal` / `size_flags_vertical` bitmask (`control.h:79-87`):** `0` = `SIZE_SHRINK_BEGIN`, `1` = `SIZE_FILL`, `2` = `SIZE_EXPAND`, `3` = `SIZE_EXPAND_FILL` (`1 | 2`), `4` = `SIZE_SHRINK_CENTER`, `6` = `SIZE_EXPAND | SIZE_SHRINK_CENTER`, `8` = `SIZE_SHRINK_END`, `10` = `SIZE_EXPAND | SIZE_SHRINK_END`, **`16` = `SIZE_MAXIMIZE` (Godot 4.8+, `14dd3c714`)**. Default is `1` (`SIZE_FILL`).
- **`mouse_filter` (`control.h:89-93`):** `0` `STOP`, `1` `PASS`, `2` `IGNORE`. Decorative child `Panel`/`TextureRect`/`Label` nodes inside interactive controls MUST set `mouse_filter = 2` (`IGNORE`) so pointer events reach the interactive target.
- **`focus_mode` (`control.h:66-71`):** `0` `NONE`, `1` `CLICK`, `2` `ALL`, `3` `ACCESSIBILITY` (4.5+). Note: Godot 4.8 also introduces `Control.AutoFocusStrategy` (`STRATEGY_BALLOON`, `d5f5ac61b`, `control.h:176-179`) as the new default automatic keyboard/gamepad focus-neighbor algorithm (`gui/common/auto_focus_strategy`).
- **`layout_direction` (`control.h:156-166`):** `0` `INHERITED`, `1` `APPLICATION_LOCALE`, `2` `LTR`, `3` `RTL`, `4` `SYSTEM_LOCALE`. Maps directly from OpenPencil `layoutDirection` (`AUTO` → `0`, `LTR` → `2`, `RTL` → `3`).
- **`CanvasItem.clip_children` (`canvas_item.h:74-79`):** `0` `DISABLED`, `1` `ONLY`, `2` `AND_DRAW`.

#### OpenPencil Layout → Godot 4 Mapping & Exact Fidelity Gaps

*(Verified against `4.8.0-rc`: no new `Control` or `Container` subclasses were added in 4.8; `SPACE_BETWEEN`, flexbox, grid spans, and nestable rounded `clip_children` remain absent.)*

| OpenPencil Property | Godot 4 Target | Exact Mapping & Verified Gaps |
| --- | --- | --- |
| `layoutMode: 'NONE'` + `horizontalConstraint` / `verticalConstraint` | `Control` (or `Panel`) with `layout_mode = 1` (Anchors) + `anchor_*` / `offset_*` | **High.** `MIN` → `anchor=(0,0)`; `MAX` → `(1,1)` with negative offsets; `CENTER` → `(0.5,0.5)` with centered offsets; `STRETCH` → `(0,1)` with edge insets; `SCALE` → fractional `(x/pw, (x+w)/pw)` with `offset=0`. |
| `layoutMode: 'HORIZONTAL' \| 'VERTICAL'`, `layoutWrap: 'NO_WRAP'` | `HBoxContainer` / `VBoxContainer` (`theme_override_constants/separation = round(itemSpacing)`) | **High** for `MIN`/`CENTER`/`MAX` (`alignment = 0/1/2`, `box_container.h:39-43`). **Gap 1:** `primaryAxisAlign: 'SPACE_BETWEEN'` still does not exist on `BoxContainer` in 4.8 → insert `Control` spacer nodes (`size_flags_horizontal/vertical = 3`, `mouse_filter = 2`) between flow children. **Gap 2:** Negative `itemSpacing` works as negative `separation`; for `itemReverseZIndex: true` ("First on top"), **Godot 4.8+** adds **`BoxContainer.reverse_sort = true`** (`e0a18ffc7`, `box_container.cpp:231`) so emitting reversed tree children + `reverse_sort = true` gives exact visual order (and RTL mirroring!) with first-on-top paint order without `z_index` hacks (`≤4.7` falls back to descending `z_index`). **Gap 3:** `counterAxisAlign: 'BASELINE'` has no `BoxContainer` equivalent (warn; approximate with `SIZE_SHRINK_END` or `CENTER`). |
| `layoutWrap: 'WRAP'` | `HFlowContainer` / `VFlowContainer` (`h_separation`, `v_separation` via `counterAxisSpacing ?? itemSpacing`) | **Medium.** `alignment` (`0/1/2`) and `last_wrap_alignment` (`flow_container.h:44-49`) exist, but no `counterAxisAlignContent: 'SPACE_BETWEEN'` or per-line cross-axis stretch. |
| `layoutMode: 'GRID'` | `GridContainer` (`columns = gridTemplateColumns.length`, `h_separation = gridColumnGap`, `v_separation = gridRowGap`) | **Low–Medium.** `GridContainer` (`grid_container.h:54-60`) still has no `columnSpan`/`rowSpan` (`gridPosition`) and no explicit `FIXED`/`FR`/`AUTO` track sizing in 4.8 (columns size strictly by max child min size + `size_flags_stretch_ratio` on `SIZE_EXPAND_FILL` children). Emit warning when spans or mixed fixed/`fr` tracks are used. |
| Padding (`paddingTop/Right/Bottom/Left`) + Background/Border | Styled frame: `PanelContainer` (`StyleBoxFlat.content_margin_*`) wrapping `HBoxContainer`/`VBoxContainer`. Unstyled frame: `MarginContainer` (`margin_*`) wrapping `BoxContainer` (omit `MarginContainer` if all paddings are `0`). | **High.** A styled auto-layout frame needs 2 nodes (`PanelContainer` → `BoxContainer`) because `BoxContainer` draws no `StyleBox`. |
| Per-axis sizing (`layoutSizing()` in `scene-graph/src/layout/sizing.ts`) | **FIXED:** `custom_minimum_size` on that axis + `SIZE_SHRINK_BEGIN` (`0`, or `4`/`8` per `counterAxisAlign`/`layoutAlignSelf`). **HUG:** `custom_minimum_size` axis `= 0` + shrink flag. **FILL (primary):** `SIZE_EXPAND_FILL` (`3`) + `size_flags_stretch_ratio = layoutGrow`. **FILL (counter):** `SIZE_FILL` (`1`). **Godot 4.8+:** Combine with **`SIZE_MAXIMIZE` (`16`)** when a `FILL` child also sets `maxWidth`/`maxHeight` inside a `HUG` container so the parent sizes toward `custom_maximum_size` while still shrinking when constrained (`container.cpp:104-110`, `box_container.cpp:95-106, 336-342`). | **High.** Note: on `BoxContainer` cross-axis, `SIZE_FILL` (`1`) stretches without expanding the container; on primary axis, `SIZE_EXPAND_FILL` (`3`) distributes spare space proportionally by `size_flags_stretch_ratio`. |
| `minWidth` / `minHeight` | `custom_minimum_size = Vector2(minW ?? 0, minH ?? 0)` | **High** (all Godot 4.x). |
| `maxWidth` / `maxHeight` | **Godot 4.7+ (improved in 4.8):** `custom_maximum_size = Vector2(maxW ?? -1, maxH ?? -1)` (`control.h:282`), optionally paired with `SIZE_MAXIMIZE (16)` on 4.8+. **Godot 4.4–4.6:** No built-in property (warn / custom container script). | **High in 4.8** (4.8 fixes `Label` autowrapping with max size `02d671b3d`, desired-size invalidation `1682361a5`, and `BoxContainer` cross-axis measurement `04e5ca390`), **Good in 4.7**, **Gap in ≤4.6.** Note `custom_maximum_size` takes precedence over `custom_minimum_size`. |
| `targetAspectRatio` | Wrap child in `AspectRatioContainer` (`ratio = w / h`, `stretch_mode`, `aspect_ratio_container.h:44-60`) | **High** for single-child aspect lock. |
| `layoutPositioning: 'ABSOLUTE'` inside auto layout | Wrap the container in a plain `Control` (or `PanelContainer`) with two siblings: the `BoxContainer` (`PRESET_FULL_RECT`) for flow children and an overlay `Control` (`mouse_filter = 2`, `PRESET_FULL_RECT`) holding anchored absolute children. (Never use `top_level = true`, which detaches from parent coordinates.) | **High** (1 extra wrapper node only when a frame actually contains mixed `AUTO` + `ABSOLUTE` children). |
| `clipsContent: true` | Sharp corners: `Control.clip_contents = true`. Rounded corners: `CanvasItem.clip_children = 2` (`CLIP_CHILDREN_AND_DRAW`) on a `Panel`/`PanelContainer` with rounded `StyleBoxFlat`. | **Critical caveat (`CanvasItem.xml:658-661`, unchanged in 4.8):** `clip_children` **cannot be nested** and cannot sit inside a `CanvasGroup`! If an ancestor already uses `clip_children`, emit a warning and fall back to `clip_contents = true` (rect clip) or a rounded-alpha shader. |
| `rotation` (`SceneNode.rotation` in degrees; `LINE` origin vs center pivot) | `Control.rotation = deg_to_rad(rotation)` + **Godot 4.6+:** `pivot_offset_ratio = Vector2(0.5, 0.5)` (`control.cpp:1695-1698`) (or `(0,0)` for `LINE`). **Godot 4.4–4.5:** static `pivot_offset = Vector2(w/2, h/2)`. | **Medium.** Containers still ignore rotated AABBs during layout; for animated rotation inside containers on 4.7+, prefer `offset_transform_rotation` + `offset_transform_pivot_ratio = Vector2(0.5, 0.5)`. |
| Scrolling (`ScrollContainer`) | `ScrollContainer` (`horizontal_scroll_mode`, `vertical_scroll_mode`, `scroll_container.h:43-50`; **4.8+** adds `scrollbar_margin_left/top/right/bottom` theme constants, `290ff5adc`, `scroll_container.h:108-111`, plus native touch scrolling `0dd568177`) | **OpenPencil gap:** `SceneNode` has no `overflowDirection` field yet (`packages/scene-graph/src/types.ts`). Only emit `ScrollContainer` when explicitly requested (e.g., `select` viewport/dropdown listing or future scroll metadata). |

### 3.4 Styling, Visuals, Effects & Shaders

Verified from `scene/resources/style_box_flat.cpp`, `scene/resources/style_box.cpp`, `style_box_texture.h`, `style_box_line.h`, `gradient_texture.h`, `canvas_item_material.h`, `back_buffer_copy.h` ([StyleBoxFlat](https://docs.godotengine.org/en/stable/classes/class_styleboxflat.html), [CanvasItem shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/canvas_item_shader.html), [Screen-reading shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/screen-reading_shaders.html)):

1. **`StyleBoxFlat` exact capabilities & hard limits (`style_box_flat.cpp:40-43, 447-556, 698-735`; verified zero new properties in 4.8):**
   - **Supported natively:** single `bg_color`, `draw_center` (`false` for stroke-only outlines), `skew`, per-side `border_width_left/top/right/bottom`, single `border_color`, `border_blend`, per-corner `corner_radius_top_left/top_right/bottom_right/bottom_left`, `corner_detail` (1–20, default 8), `anti_aliasing` / `anti_aliasing_size` (4.8 `1e9ea17be` makes AA feather sizing oversampling-aware for crisp `canvas_items` scaling), per-side `expand_margin_*`, per-side `content_margin_*`, and **one** drop shadow (`shadow_color`, `shadow_size`, `shadow_offset`).
   - **Border alignment & `strokesIncludedInLayout` math (`style_box_flat.cpp:40-43, 466, 496`, `style_box.cpp:79-87`):**
     - `StyleBoxFlat::draw()` first expands `p_rect` outward by `expand_margin_*` to get `style_rect` (L466), then insets `infill_rect` inward by `border_width_*` (L496).
     - Therefore: `INSIDE` stroke → `expand_margin = 0`; `CENTER` stroke → `expand_margin = weight / 2`; `OUTSIDE` stroke → `expand_margin = weight`.
     - `StyleBox::get_margin(side)` returns `border_width[side]` whenever `content_margin[side] < 0` (the `-1` default). Setting `content_margin_*` explicitly to `padding` (when `strokesIncludedInLayout == false`) or `padding + insideBorderWidth` (when `strokesIncludedInLayout == true`) reproduces Figma's exact box model!
   - **Hard limits of `StyleBoxFlat` (unchanged in 4.8; must emit structured warnings like `ExportEffectWarning`):**
     - Only **1 fill color** and **1 border color** (no gradients, no per-side border colors).
     - No dashed borders (`dashPattern` → warn or `.gdshader` / SVG).
     - No `cornerSmoothing` (squircle corners → approximate circular radius + warn).
     - Only **1 drop shadow**, and `shadow_size` is a linear fade ramp (`shadow_rect = style_rect.grow(shadow_size)`, L532–538)—not a true Gaussian blur with separate `radius` + `spread`, and no inner shadow or blur. Approximate with `shadow_size = round(radius / 2 + spread)` (and expand/offset adjustment) + note visual delta.
2. **Other `StyleBox` types (unchanged in 4.8):**
   - `StyleBoxTexture` (`style_box_texture.h:61-86`): 9-slice (`texture_margin_*`, `axis_stretch_horizontal/vertical`, `modulate_color`), **no corner radius or border**.
   - `StyleBoxLine` (`style_box_line.h:48-60`): `color`, `thickness`, `vertical`, `grow_begin`, `grow_end` — ideal for `HSeparator`/`VSeparator` and `LINE` nodes.
   - `StyleBoxEmpty` (`style_box.h:75-81`): zero-draw box with optional `content_margin_*` — ideal for transparent focus/normal states on unstyled `Button`s or `PanelContainer`s.
3. **Gradients (`gradient_texture.h:77-86`):**
   - `GradientTexture2D` supports `FILL_LINEAR (0)`, `FILL_RADIAL (1)`, `FILL_SQUARE (2)`, and **`FILL_CONIC (3)` (Godot 4.7+)** with `fill_from`, `fill_to` (normalized `0..1`, derived from OpenPencil's `gradientTransform` via `@open-pencil/scene-graph/gradient`), and `Gradient` `offsets`/`colors`.
   - `GRADIENT_DIAMOND` has no direct `GradientTexture2D` fill (`FILL_SQUARE` is axis-aligned square, not rotated 45° diamond) → `.gdshader` or SVG fallback.
   - Rounded gradient + border requires either `clip_children` or a compact `canvas_item` SDF `.gdshader`.
4. **Effects & Shaders (`Effect.type` in `packages/scene-graph/src/types.ts:385-394`):**
   - `INNER_SHADOW`, `LAYER_BLUR`, `FOREGROUND_BLUR`, `GLASS`, `NOISE`, `TEXTURE`, `SHADER`: Not supported by `StyleBoxFlat`. MVP emits structured export warnings; Phase 4 emits optional `.gdshader` (`shader_type canvas_item;`).
   - **`BACKGROUND_BLUR` (`BackBufferCopy` exact caveat, `doc/classes/BackBufferCopy.xml:6-9`):** Sampling `uniform sampler2D screen_texture : hint_screen_texture, filter_linear_mipmap;` with `textureLod(screen_texture, SCREEN_UV, lod)` blurs what was drawn *before* the node. However, Godot only copies the back-buffer **once** unless a `BackBufferCopy` (`copy_mode = COPY_MODE_VIEWPORT` or `COPY_MODE_RECT`) precedes each overlapping blur layer; and crucially **`BackBufferCopy` inherits `Node2D`, NOT `Control`**, so `Control` anchors/containers break if controls are children of `BackBufferCopy`—`BackBufferCopy` must be inserted as a **sibling immediately before** the blurred `Control`! Also note `CanvasItem.texture_filter` / mipmaps availability depends on renderer (Forward+/Mobile vs Compatibility GLES3, where screen mipmaps are limited).
5. **Opacity, Blend Modes & Masks:**
   - `opacity` → `CanvasItem.modulate = Color(1, 1, 1, opacity)` (multiplies node + children, matching Figma layer opacity; use `self_modulate` only when dimming a node without its children). Note: `modulate` multiplies children independently (not isolated group alpha unless wrapped in a `CanvasGroup` — which also inherits `Node2D`, breaking `Container` layout!).
   - `blendMode` → `CanvasItemMaterial.blend_mode` (`canvas_item_material.h:39-46`) supports ONLY `BLEND_MODE_MIX (0)` (`NORMAL`/`PASS_THROUGH`), `BLEND_MODE_ADD (1)` (`LINEAR_DODGE`), `BLEND_MODE_SUB (2)`, `BLEND_MODE_MUL (3)` (`MULTIPLY`), `BLEND_MODE_PREMULT_ALPHA (4)`, `BLEND_MODE_DISABLED (5)`. All other Figma blend modes (`SCREEN`, `OVERLAY`, `DARKEN`, `LIGHTEN`, `SOFT_LIGHT`, `HARD_LIGHT`, `COLOR_BURN`, `COLOR_DODGE`, `DIFFERENCE`, `EXCLUSION`, `HUE`, `SATURATION`, `COLOR`, `LUMINOSITY`) require a `hint_screen_texture` shader (warn in MVP).
   - `isMask` (`ALPHA`/`VECTOR`/`LUMINANCE`): `CLIP_CHILDREN_ONLY (1)` on the mask shape handles simple alpha masks when children are reparented under the mask (subject to the non-nesting caveat); sibling Figma masks / `LUMINANCE` masks require a shader or flattened SVG/PNG fallback + warning.

### 3.5 Typography

Verified from `scene/resources/font.h`, `scene/resources/font.cpp`, `modules/text_server_adv/text_server_adv.cpp`, `scene/gui/label.h`, `scene/resources/label_settings.h`, `scene/gui/rich_text_label.h`, `servers/text/text_server.h` ([FontVariation](https://docs.godotengine.org/en/stable/classes/class_fontvariation.html), [LabelSettings](https://docs.godotengine.org/en/stable/classes/class_labelsettings.html), [RichTextLabel BBCode](https://docs.godotengine.org/en/stable/tutorials/ui/bbcode_in_richtextlabel.html)):

1. **CRITICAL: `FontVariation.variation_opentype` exact `.tres` serialization (verified unchanged in 4.8: `font.cpp:2440-2445`, `text_server_adv.cpp:812, 2140-2148, 6067-6077`):**
   - `TextServerAdvanced` and `FontFile::find_variation` check ONLY:
     1. The **32-bit big-endian integer OpenType tag** (`(c0 << 24) | (c1 << 16) | (c2 << 8) | c3`):
        - `'wght'` → **`2003265652`** (`0x77676874`)
        - `'wdth'` → **`2003072104`** (`0x77647468`)
        - `'ital'` → **`1769234796`** (`0x6974616C`)
        - `'slnt'` → **`1936486004`** (`0x736C6E74`)
        - `'opsz'` → **`1869640570`** (`0x6F70737A`)
     2. OR `TextServer.tag_to_name(tag)`, which returns the human name (`"weight"`, `"width"`, `"italic"`, `"slant"`, `"optical_size"`) for registered axes or `"custom_<4cc>"` for custom axes.
   - **Writing `{ "wght": 600 }` in `.tres` STILL SILENTLY DOES NOTHING in Godot 4.8** (even though `doc/classes/FontVariation.xml` misleadingly cites `"wght"`). Moreover, `_find_sys_font_for_text()` (`text_server_adv.cpp:6067-6077`) checks ONLY the integer tag.
   - **Rule for OpenPencil codegen:** Always emit **integer OpenType tag keys** in `variation_opentype` (e.g., `variation_opentype = { 2003265652: 600, 1869640570: 14 }`), computed cleanly from the 4-char axis tag!
   - By contrast, `FontVariation.opentype_features` goes through `TextServerAdvanced::_add_features()` (`text_server_adv.cpp:7026-7042`), which calls `_name_to_tag()` on string keys—so either 4-char strings (`{ "tnum": 1, "liga": 0 }`) or integer tags work.
2. **Other `FontVariation` & `LabelSettings` properties (`font.cpp:2938-2959`, `label_settings.h` unchanged in 4.8):**
   - `spacing_glyph` (int px — maps `Math.round(textLengthPixels(node.letterSpacing, node.fontSize))`), `spacing_space`, `spacing_top`, `spacing_bottom`, `baseline_offset`, `variation_embolden` (synthetic bold fallback when static font lacks weight), `variation_transform = Transform2D(1, 0.25, 0, 1, 0, 0)` (synthetic italic fallback when static font lacks italic face).
3. **`Label` + `LabelSettings` vs `RichTextLabel`:**
   - **Use `Label`** when `styleRuns.length === 0`, no `textParagraphs` lists, no hyperlinks, and no `UNDERLINE`/`STRIKETHROUGH` (since `Label` has no native underline/strikethrough!).
     - Properties: `horizontal_alignment` (`0` Left, `1` Center, `2` Right, `3` Fill/Justified), `vertical_alignment` (`0` Top, `1` Center, `2` Bottom), `autowrap_mode` (`0` Off for `WIDTH_AND_HEIGHT`, `3` `AUTOWRAP_WORD_SMART` for `HEIGHT`/`NONE`, `text_server.h:98-103`), `text_overrun_behavior` (`3` `OVERRUN_TRIM_ELLIPSIS` when `textTruncation === 'ENDING'`, `text_server.h:123-131`), `clip_text = true` (required alongside `text_overrun_behavior` or fixed box), `max_lines_visible` (`maxLines ?? -1`), `uppercase = (textCase === 'UPPER')`. (For `LOWER`/`TITLE`, transform emitted string or warn; `SMALL_CAPS` → `opentype_features = { "smcp": 1 }`.)
     - **Godot 4.8+ auto-fit font sizing (`825c4fe1c`):** Both `Label` (`label.h:81-84`) and `RichTextLabel` (`rich_text_label.h:768-771`) add `resize_font_to_fit`, `minimum_font_size`, and `maximum_font_size` (useful if an explicit auto-shrink text option is added later; leave `false` by default to match Figma fixed font sizes).
     - **Theme vs `LabelSettings` caveat:** Setting `label_settings` overrides ALL `Label` theme font/color/size items (`Label` ignores `Theme` font colors while `label_settings` is assigned!). Therefore, for **themed components** (which must swap colors on Light/Dark theme change), prefer `theme_type_variation` on `Label` (`Label/fonts/font`, `Label/font_sizes/font_size`, `Label/colors/font_color`, `Label/constants/line_spacing`, `Label/constants/paragraph_spacing`) over inline `LabelSettings`—and reserve `LabelSettings` for standalone text styles or Godot 4.5+ stacked outlines/shadows (`stacked_outline_count`, `stacked_shadow_count`).
   - **Use `RichTextLabel`** when `styleRuns.length > 0`, `textDecoration !== 'NONE'`, hyperlinks exist, or `textParagraphs` contains lists (`textListItems` from `@open-pencil/scene-graph/text`).
     - Required properties: `bbcode_enabled = true`, `fit_content = true` (when hugging height), `scroll_active = false`, `autowrap_mode = 3` (or `0` for `WIDTH_AND_HEIGHT`), `horizontal_alignment`, `vertical_alignment`.
     - BBCode tags (no new tags in 4.8): `[color=#...]`, `[font_size=...]`, `[b]`, `[i]`, `[u]`, `[s]`, `[url=...]`, `[ul]`/`[ol]` (lists), `[font gl=...]` (glyph spacing), `[opentype_features]`. Note `text_overrun_behavior` is not built into `RichTextLabel` like `Label`.
     - **Godot 4.8 improvements:** `TextServerAdvanced` now shapes adjacent spans with identical font/language as one (`f94be4b0c`, preserving kerning/ligatures across inline `[color]`/`[u]` style runs!), `[font_size][p]` nesting no longer inserts a blank first line (`76fd24073`), and `resource_access_flags` (`6969b0011`, default `3` = `res://` + `user://`) restricts BBCode external asset paths while still allowing generated `res://` assets.
4. **`lineHeight` → `line_spacing` math (`doc/classes/Label.xml:133-135`, `packages/scene-graph/src/text/lengths.ts:12-35`):**
   - Figma `lineHeight` (resolved via `lineHeightPixels(node.lineHeight, node.fontSize)`) is the **total line box height** (e.g., `24px` for `16px` font).
   - Godot `Label` `line_spacing` (default `3px`) is **additional vertical pixels added to the font's natural line height** (`ascent + descent`, which for typical fonts like Inter is ~`1.2 * fontSize`, or exact metrics when font metrics are available via Core's `fontManager`).
   - Formula: `line_spacing = Math.round(lineHeightPx - naturalLineHeightPx)` (can be negative, per `Label.xml:134`). When `node.lineHeight === null` (automatic), omit `line_spacing` or set `0` (note Godot's default `3px` differs slightly from `0`).

### 3.6 Images, SVGs, and Vectors

Verified from `scene/gui/texture_rect.h`, `scene/gui/nine_patch_rect.h`, `scene/resources/dpi_texture.h`, `modules/svg/image_loader_svg.cpp`, `doc/classes/DPITexture.xml` ([TextureRect](https://docs.godotengine.org/en/stable/classes/class_texturerect.html), [DPITexture](https://docs.godotengine.org/en/stable/classes/class_dpitexture.html), [Importing images](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html)):

- **`TextureRect` exact enums (`texture_rect.h:39-56`):**
  - `ExpandMode`: `0` `KEEP_SIZE`, `1` `IGNORE_SIZE`, `2` `FIT_WIDTH`, `3` `FIT_WIDTH_PROPORTIONAL`, `4` `FIT_HEIGHT`, `5` `FIT_HEIGHT_PROPORTIONAL`.
  - `StretchMode`: `0` `SCALE`, `1` `TILE`, `2` `KEEP`, `3` `KEEP_CENTERED`, `4` `KEEP_ASPECT`, `5` `KEEP_ASPECT_CENTERED`, `6` `KEEP_ASPECT_COVERED`.
- **Mapping OpenPencil `ImageScaleMode` (`packages/scene-graph/src/types.ts:203`):**
  - Always set `expand_mode = 1` (`EXPAND_IGNORE_SIZE`) so the `TextureRect` obeys OpenPencil's box/container sizing instead of forcing native image pixel dimensions.
  - `FILL` → `stretch_mode = 6` (`STRETCH_KEEP_ASPECT_COVERED`) + `clip_contents = true`
  - `FIT` → `stretch_mode = 5` (`STRETCH_KEEP_ASPECT_CENTERED`)
  - `TILE` → `stretch_mode = 1` (`STRETCH_TILE`)
  - `CROP` (`imageTransform`) → **Gap:** `TextureRect` cannot apply an arbitrary affine UV crop matrix; requires an `AtlasTexture` (axis-aligned crop) or `canvas_item` UV shader (warn if rotated/skewed).
  - `flipX` / `flipY` → `TextureRect.flip_h` / `flip_v` (`texture_rect.h:59-60`).
  - `ImageFilters` (exposure/contrast/saturation/etc.) → requires a `canvas_item` shader (warn in MVP).
- **SVGs, Vectors & Icons (`modules/svg/image_loader_svg.cpp:35-115`, `modules/svg/SCsub`, `thirdparty/thorvg/inc/config.h`):**
  - Godot rasterizes SVGs with **ThorVG** — updated from `1.0.3` (Godot 4.7) to **`1.1.3`** in Godot 4.8 (`edc166b0e`, `thirdparty/README.md:1111`), while `DPITexture` and `TextureRect` properties are unchanged in 4.8.
  - **ThorVG caveats (verified in `4.8.0-rc` `modules/svg/SCsub` & `tvgSvgBuilder.cpp:469-498`):** `<feGaussianBlur>`, `<clipPath>`, `<mask>`, `<pattern>`, `<linearGradient>`, `<radialGradient>`, and `stroke-dasharray` are supported, whereas `<feDropShadow>` is unsupported and **`<text>`/`<tspan>` still cannot render fonts** because `modules/svg/SCsub` does not compile ThorVG's TTF loader (`THORVG_TTF_LOADER_SUPPORT` is absent). OpenPencil's `renderNodeSVGElement()` (`packages/core/src/io/formats/svg/export.ts`, injected via callback just like `packages/core/src/io/formats/html/vectors.ts`) outputs flat `<path>` elements with inline presentation attributes—ideal for ThorVG—provided text nodes are emitted as Godot `Label`/`RichTextLabel` rather than SVG `<text>`.
  - **`DPITexture` (Godot 4.5+) vs `CompressedTexture2D` SVG import:**
    - Standard `.svg` files imported into Godot become `CompressedTexture2D` rasterized once at a fixed `svg/scale` (blurry if scaled up at runtime or high-DPI `canvas_items` stretch).
    - `DPITexture` (`doc/classes/DPITexture.xml:6-35`) stores SVG source and **automatically re-rasterizes** to match viewport oversampling (`canvas_items` stretch / HiDPI), and supports `color_map` for theme-aware icon tinting (or `TextureRect.modulate` on white/currentColor monochrome icons!).
    - Note: In `.tscn`/`.tres`, `.svg` files imported as external files default to `CompressedTexture2D` unless imported as `DPITexture` (`.import` `importer="dpi_texture"` / or built as a `DPITexture` sub-resource via `DPITexture.create_from_string()`). For clean project ergonomics, emit `.svg` asset files in `assets/icons/` (with `modulate` tinting for monochrome `readIconTint` icons) and optionally support `DPITexture` sub-resources or `.svg` import presets on Godot 4.5+.

### 3.7 Complete Behaviours, Interactive Controls & Accessibility Mapping

Verified against **ALL 22 `BEHAVIOUR_KINDS`**, **6 `OVERLAY_KINDS`**, **6 `INTERACTION_STATES`**, and **3 `LISTING_PARTS`** (`packages/scene-graph/src/behaviours/kinds.ts:2-62, 148-298`) and **Godot `4.8.0-rc` `doc/classes/*.xml`** (note: in 4.8+, interactive controls also expose `sounds` theme items such as `hover_sound`/`pressed_sound`/`focus_sound` per `95f99f958`):

| OpenPencil Behaviour | Overlay? | `invalid`? | Godot 4 Target Node(s) | Exact Godot Theme Items (`styles` / `colors` / `icons`) | Exact Godot Signals | Notes & Fidelity Gaps |
| --- | --- | --- | --- | --- | --- | --- |
| `button` | No | No | `Button` OR `PanelContainer` + `Button` overlay (see Compound-Button section below) | `styles`: `normal`, `hover`, `pressed`, `disabled`, `focus`, `hover_pressed` (+ `*_mirrored`); `colors`: `font_color`, `font_hover_color`, `font_pressed_color`, `font_disabled_color`, `font_focus_color`, `icon_*_color`; `constants`: `click_margin` (**4.8+**, `81007a82f`) | `pressed()`, `button_down()`, `button_up()` | Native `Button` ignores child `Control` layout! See explicit design rule below. In 4.8+, `click_margin` expands small button hit areas natively. |
| `toggle` | No | No | `Button` (`toggle_mode = true`) | Same as `Button` (notably `pressed` & `hover_pressed` for toggled-on states) | `toggled(toggled_on: bool)` | Maps `value` boolean directly to `button_pressed`. |
| `textField` | No | Yes | `LineEdit` | `styles`: `normal`, `focus`, `read_only`; `colors`: `font_color`, `font_placeholder_color`, `font_uneditable_color`, `caret_color`, `selection_color` | `text_changed(new_text: String)`, `text_submitted(new_text: String)`, `editing_toggled(toggled_on: bool)` | Maps `disabled` → `editable = false` (`read_only` style). `filled` placeholder look maps to `font_placeholder_color`. No native `hover` or `invalid` stylebox (handle in `@tool` script). |
| `textarea` | No | Yes | `TextEdit` (`wrap_mode = 1`) | `styles`: `normal`, `focus`, `read_only`; `colors`: `font_color`, `font_placeholder_color`, `font_readonly_color`, `background_color`, `caret_color`, `selection_color` | `text_changed()`, `text_set()` | Same `editable = false` / `invalid` script handling as `LineEdit`. |
| `numberField` | No | Yes | `SpinBox` (or custom `HBoxContainer` + `LineEdit` + `increment`/`decrement` `Button`s when parts are bound) | `SpinBox` `styles`: `up_background*`, `down_background*`; `icons`: `up*`, `down*`; `constants`: `icon_max_width` (**4.8+**, `18a86e388`); inner `LineEdit` via `get_line_edit()` | `Range.value_changed(value: float)` | **4.8+:** Use `SpinBox.format` (`"%d px"`, `16896909e`) instead of deprecated `prefix`/`suffix`. If `increment`/`decrement` slots are explicitly bound with custom designs, custom `HBoxContainer` + `LineEdit` + two `Button`s preserves exact designed steppers while exposing `value`, `min_value`, `max_value`, `step`, `value_changed`. |
| `switch` | No | Yes | `CheckButton` OR custom `BaseButton` + designed `thumb` child | `CheckButton` `icons`: `checked`, `unchecked`, `checked_disabled`, `unchecked_disabled` (+ `*_mirrored`) + `Button` styles | `toggled(toggled_on: bool)` | When `thumb` slot is explicitly bound, a designed track `PanelContainer` + animated `thumb` `Control` + invisible `BaseButton` (`toggle_mode = true`) preserves Figma's exact switch geometry & spring thumb tween! |
| `checkbox` | No | Yes | `CheckBox` OR custom `BaseButton` + designed `indicator` | `CheckBox` `icons`: `checked`, `unchecked`, `checked_disabled`, `unchecked_disabled` + `Button` styles | `toggled(toggled_on: bool)` | Same: native `CheckBox` when icon-based; custom `BaseButton` wrapper when `indicator` slot holds custom vector/layout. |
| `radio` | No | Yes | `CheckBox` (with `button_group` assigned) OR custom `BaseButton` (`toggle_mode = true`, `button_group`) | `CheckBox` `icons`: `radio_checked`, `radio_unchecked`, `radio_checked_disabled`, `radio_unchecked_disabled` | `toggled(toggled_on: bool)` | Godot's `CheckBox` automatically switches to `radio_*` icons when a `ButtonGroup` is assigned! |
| `radioGroup` | No | Yes | `VBoxContainer`/`HBoxContainer` + shared `ButtonGroup` `[sub_resource]` | Container `separation` | `ButtonGroup.pressed(button: BaseButton)` → forward as typed `value_changed(value: String)` | Assigns shared `ButtonGroup` to every `radio` item in the `items` slot. |
| `toggleGroup` | No | No | `HBoxContainer`/`VBoxContainer` + script managing single/multi `Button` (`toggle_mode = true`) items | Container `separation` | Custom `value_changed(value: String)` | Uses `ButtonGroup` (`allow_unpress = true`) for single-select toggle groups. |
| `slider` | No | No | `HSlider` / `VSlider` (orientation from `track` aspect or `layoutMode`) | `styles`: `slider`, `grabber_area`, `grabber_area_highlight`; `icons`: `grabber`, `grabber_highlight`, `grabber_disabled`, `tick`; `constants`: `grabber_max_size`, `tick_max_size` (**4.8+**, `0fb88667e`) | `Range.value_changed(value: float)`, `drag_started()`, `drag_ended(value_changed: bool)` | `min_value`, `max_value`, `step`, `value` from `behaviour.numbers.value`. **4.8+** `grabber_max_size` scales custom SVG/PNG grabber textures cleanly to designed thumb dimensions. |
| `progress` | No | No | `ProgressBar` (`show_percentage = false`) | `styles`: `background`, `fill`; `colors`: `font_color` | `Range.value_changed(value: float)` | Maps `track` StyleBox → `background`, `indicator` StyleBox → `fill`, `behaviour.numbers.value` → `min_value`/`max_value`/`value`. |
| `tabs` | No | No | `TabContainer` (standard) OR `VBoxContainer` (`TabBar` / custom trigger `HBoxContainer` + panel stack) | `TabContainer` `styles`: `panel`, `tabbar_background`, `tab_selected`, `tab_unselected`, `tab_hovered`, `tab_disabled`, `tab_focus`; `colors`: `font_selected_color`, `font_unselected_color`, `font_hovered_color`, `font_disabled_color` | `tab_changed(tab: int)`, `tab_selected(tab: int)` | **4.8+** adds `tab_sizing` (`FIT_CONTENT`/`UNIFORM`/`JUSTIFY`/`EXPAND`, `ac5d2eb75`) on `TabContainer` & `TabBar` for full-width/equal-width tabs natively. When triggers are custom `tab` behaviour instances with complex layout, use a `BoxContainer` of `tab` buttons (with `ButtonGroup`) + visible-toggled panel stack. |
| `tab` | No | No | `Button` (`toggle_mode = true`) inside `tabs` list | `Button` styles (`normal`, `hover`, `pressed`, `disabled`, `focus`) | `toggled(toggled_on: bool)` | Drives active/inactive variant inside `tabs` `list` slot. |
| `collapsible` | No | No | **`FoldableContainer` (Godot 4.5+)** (fallback 4.4: `VBoxContainer` + toggle `Button` + content) | `FoldableContainer` `styles`: `panel`, `title_panel`, `title_hover_panel`, `title_collapsed_panel`, `title_collapsed_hover_panel`, `focus`; `icons`: `expanded_arrow`, `folded_arrow` (+ `*_mirrored`); `constants`: `icon_max_width` (**4.8+**, `1a0d5d8c9`) | `folding_changed(is_folded: bool)` | Note: `FoldableContainer` takes a plain `title: String`; if `trigger`/`header` slot has custom multi-node layout, use `VBoxContainer` + custom trigger `BaseButton` + content visibility toggle. |
| `accordion` | No | No | `VBoxContainer` of `FoldableContainer`s sharing a `FoldableGroup` `[sub_resource]` (4.5+) | Container `separation` + `FoldableContainer` theme | Forward active item change | `FoldableGroup` enforces single-open exclusivity natively (`allow_folding_all = true`). |
| `popover` | **Yes** | No | Trigger + `PopupPanel` (with `placementOf` side/align/offset) | `PopupPanel` `styles`: `panel` | `about_to_popup()`, `popup_hide()` | Position `PopupPanel` via `popup(Rect2i(...))` relative to trigger's `get_screen_rect()`. |
| `tooltip` | **Yes** | No | Trigger `Control` overriding `_make_custom_tooltip(for_text)` returning instanced content scene (or `PopupPanel` on hover/focus) | `TooltipPanel` / `TooltipLabel` or content scene's own styles | `mouse_entered`, `focus_entered` | Overriding `_make_custom_tooltip()` integrates with Godot's native tooltip delay, viewport clamping, and `Control.tooltip_text`! |
| `hoverCard` | **Yes** | No | Trigger + `PopupPanel` (`unfocusable = true`) opened on `mouse_entered`/`focus_entered` with hover-intent timer | `PopupPanel` `styles`: `panel` | `popup_hide()` | Keeps open while pointer is over trigger or card. |
| `dropdownMenu` | **Yes** | No | `MenuButton` (native `PopupMenu`) OR Trigger + `PopupPanel` (for custom item layouts) | `PopupMenu` `styles`: `panel`, `hover`, `separator`, `labeled_separator_left/right`; `colors`: `font_color`, `font_hover_color`, `font_disabled_color`, `font_separator_color`; `icons`: `checked*`, `unchecked*`, `indeterminate*` (**4.8+**, `78ec39f8f`) | `PopupMenu.id_pressed(id: int)`, `index_pressed(index: int)` | **Maps `LISTING_PARTS` directly:** `separator` → `add_separator()`, `label` → `add_separator(label_text)`, `group` → `add_separator(group_label)` + items (or nested `PopupMenu` submenu). **4.8+** adds `set_item_indeterminate()` (`item_{index}/indeterminate`) and native touch scrolling (`662cd3858`). |
| `select` | **Yes** | No | `OptionButton` (native `PopupMenu`) OR Trigger + `PopupPanel` + `ScrollContainer` | `OptionButton` (`Button` styles + `arrow` icon) + `PopupMenu` styles | `item_selected(index: int)`, `item_focused(index: int)` | Maps `value` text prop to selected item text; `LISTING_PARTS` (`separator`/`label`/`group`) map onto `get_popup()` (`PopupMenu`). |
| `dialog` | **Yes** | No | Trigger + `PopupPanel` / `Window` (modal/exclusive) OR full-viewport backdrop `ColorRect` + centered `PanelContainer` (recommended for in-viewport UI!) | `Window` / `AcceptDialog` `styles`: `panel`, `embedded_border` | `close_requested()`, `confirmed()`, `canceled()` | **Important Godot UX detail:** `Window` opens a native OS window unless `ProjectSettings` `display/window/subwindows/embed_subwindows = true`! An embedded modal overlay (`CanvasLayer` + dim `ColorRect` + centered `PanelContainer` + Escape/focus trap) works consistently across desktop, web, and mobile regardless of `embed_subwindows`. |

#### Handling `INTERACTION_STATES` & the `invalid` State Gap
- OpenPencil's 6 `INTERACTION_STATES` (`packages/scene-graph/src/behaviours/kinds.ts:53-60`): `rest`, `hover`, `pressed`, `focus`, `disabled`, `invalid`.
- Godot `Button` natively supports 5 (`normal`, `hover`, `pressed`, `focus`, `disabled`, plus `hover_pressed`); `LineEdit`/`TextEdit` natively support only 3 (`normal`, `focus`, `read_only`).
- **Godot has NO built-in `invalid` theme state on any `Control`!**
- **Clean solution:** For any form control with `hasInvalidState(kind)` (`textField`, `textarea`, `numberField`, `switch`, `checkbox`, `radio`, `radioGroup`) that draws an `invalid` variant/state:
  1. Emit an `@export var invalid: bool = false` property on the `@tool` script.
  2. In `Theme` `.tres`, generate a sibling type variation suffixed `Invalid` (e.g. `AppInput` + `AppInputInvalid` with `base_type = &"LineEdit"`).
  3. In `_apply_state()`, swap `theme_type_variation = &"AppInputInvalid"` when `invalid and not disabled`, preserving the exact precedence documented in `packages/docs/development/behaviours-and-preview.md:57` (**disabled wins over invalid; invalid wins over hover/focus**)!

#### Solving the Compound-Button Children Problem Without Heuristic Inference
- **The engine constraint (`scene/gui/button.cpp:39-46`):** `Button` inherits `BaseButton → Control` (not `Container`). `Button::get_minimum_size()` measures ONLY `text`, `icon`, and its `StyleBox` margins—it ignores all child `Control`s.
- **The OpenPencil constraint (`AGENTS.md`):** We MUST NOT infer "simple button vs compound button" from layer names (e.g., guessing a child named `"Icon"` is the button's icon) or arbitrary child-count thresholds.
- **Two clean, deterministic, non-heuristic architectures (user/config selectable or structural):**
  1. **Uniform `PanelContainer` + `BaseButton` overlay (100% layout fidelity, zero heuristics):** Every `button` behaviour emits a `PanelContainer` root (driving layout, padding, and `StyleBoxFlat` appearance), containing the exact designed child tree (`HBoxContainer` with `Label`, icons, badges, slots, etc., all `mouse_filter = 2`), plus a sibling/child full-rect invisible `Button` (`flat = true`, `StyleBoxEmpty` for `normal`/`hover`/`pressed`/`disabled`, real `StyleBox` for `focus` so focus rings draw on top!) whose `mouse_entered`/`mouse_exited`/`button_down`/`button_up`/`focus_entered` (or `draw` / `get_draw_mode()`) sync the `PanelContainer`'s active `StyleBox` from `Theme`!
  2. **Native `Button` mode (idiomatic Godot, explicit contract only):** Use a native `Button` directly ONLY when explicitly chosen via an export option (e.g. `buttonMode: 'native' | 'container'`) OR when the `button` component contains **strictly** a single `TEXT` layer (and zero other non-hidden children) with no custom sub-node styling changes across states—a purely structural equivalence, never name-based inference.
  - **Recommendation:** Default to **Uniform `PanelContainer` + `Button` HitTarget** when the button has >1 visual layer or non-trivial child layout, OR expose an explicit `native` vs `faithful` option so Godot developers who want bare `Button` nodes can opt in cleanly.

#### AccessKit Accessibility Mapping (Godot 4.5+)
From `scene/gui/control.h:303-310` and `control.cpp:5023-5029`:
- `dialog`: Bind `title` slot's node path into `accessibility_labeled_by_nodes` and `description` slot's node path into `accessibility_described_by_nodes` on the dialog content container!
- `dropdownMenu` / `select` `LISTING_PARTS`: For a `group` with `groupLabel()` (`packages/scene-graph/src/behaviours/listing.ts:140-142`), bind the label's `NodePath` into `accessibility_labeled_by_nodes`.
- `Container.accessibility_region = true` (Godot 4.7+) on landmark/dialog/panel containers.
- `focus_mode = 2` (`FOCUS_ALL`) on interactive controls; `0` (`FOCUS_NONE`) on decorative labels/containers.

### 3.8 GDScript 2.0 `@tool` Scripts, Components, Slots & Round-Tripping

Verified from `scene/resources/packed_scene.cpp:423-544`, `modules/gdscript/doc_classes/@GDScript.xml:406-433, 601-623` ([Running code in the editor](https://docs.godotengine.org/en/stable/tutorials/plugins/running_code_in_the_editor.html), [GDScript exports](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html)):

1. **Exact `@export` setter execution order vs `_ready()` (`packed_scene.cpp:423-544`):**
   - When `PackedScene::instantiate()` creates a node, it runs in this **exact order**:
     1. `node->set_script(...)` (L423/426) — initializes member defaults.
     2. `node->set(prop_name, value)` for every serialized property in `.tscn` (L494) — **invokes every `@export` setter BEFORE children are added and BEFORE `_ready()` runs!**
     3. `parent->_add_child_nocheck(node, ...)` for child nodes (L543).
     4. Later, when added to `SceneTree`: `@onready` variables initialize, then `_ready()` executes!
   - **Mandatory generated pattern:** Every `@export` setter MUST store the backing value first, then guard child/UI updates with `if is_node_ready(): _apply_state()`, and `_ready()` MUST call `_apply_state()` once to synchronize initial serialized values!
     ```gdscript
     @export var label_text: String = "Button":
         set(value):
             label_text = value
             if is_node_ready():
                 _apply_state()
     ```
   - Use **Scene Unique Names** (`unique_name_in_owner = true` in `.tscn`, referenced via `@onready var _label: Label = %Label` or `get_node_or_null("%Label")`) so moving/re-nesting layout wrappers never breaks node paths!
   - **Godot 4.8 GDScript linter & parser rules (mandatory for warning-free output):**
     - **Never emit `@onready var _label = %Label as Label`:** Godot 4.8 adds the **`ONREADY_WITH_CAST`** warning (`a38846d38`, `gdscript_linter.cpp:83-97`, default = Warn) because `as` silently produces `null` on type mismatch. Always emit explicitly typed `@onready var _label: Label = %Label`!
     - **Never emit standalone string comments:** Godot 4.8 disallows strings as comments (`4e7388953`); always emit `#` comments (or `##` doc comments).
2. **`@export_enum`, `@export_group`, `class_name`, Typed Signals:**
   - `@export_enum("Primary", "Secondary") var variant: String = "Primary"` (`@GDScript.xml:406-432`): **Always type variant props as `String` (or `StringName` on Godot 4.8+, `1e5e3c7ee` — never `int`)** so `.tscn` instance overrides serialize readable names (`variant = "Secondary"`) and survive adding/reordering variant options in OpenPencil! (An `int`-backed `@export_enum` silently shifts every instance if a new variant is inserted before existing ones; keeping `String` stays portable across 4.4–4.8.) Note: no new `@export*` annotations were added in 4.8.
   - `@export_group("Appearance")` / `@export_group("Content")` / `@export_group("State")` (`@GDScript.xml:601-623`) organize Inspector properties cleanly.
   - **`class_name` trade-off:** Adding `class_name AppButton` registers the script globally in Godot's `global_script_class_cache.cfg` (allowing typed references `var btn: AppButton`), **but** collides project-wide if two pages/documents define a `Button` component (or collides with built-in Godot classes like `Button`, `Label`, `Panel`, `TabBar`, `ProgressBar`—which is a **hard GDScript parse error**!).
     - **Rule:** Make `class_name` **opt-in or prefixed** (e.g. `--class-prefix UI` → `class_name UIButton`, or omit `class_name` by default when no prefix is given, and ALWAYS check against Godot's built-in `ClassDB` reserved class names!).
   - Emit typed GDScript 2.0 signals (`signal pressed`, `signal toggled(toggled_on: bool)`, `signal value_changed(value: float)`).
3. **Scene Composition & Slots (`SLOT` properties):**
   - Expose each non-behaviour `SLOT` frame as a uniquely named container (`%ContentSlot`, `unique_name_in_owner = true`).
   - Support two Godot-idiomatic ways to populate a slot:
     1. `@export var content_scene: PackedScene` (instantiated into `%ContentSlot`, clearing default placeholder children when non-null—works live in `@tool`!).
     2. `[editable path="..."]` in parent scenes for direct scene-tree insertion into `%ContentSlot` when an OpenPencil instance owns custom slot children (`ownsSlotContent` in `packages/scene-graph/src/slots/frames.ts:15-24`).
4. **User-Code Preservation & Round-Tripping Patterns:**
   Overwriting hand-edited `.tscn` or `.gd` files breaks real game projects. Three proven Godot patterns:
   - **Pattern A — Generated View + User Controller (recommended default for CLI sync):** OpenPencil owns `generated/app_button.tscn` + `generated/app_button.gd` (tracked in `.openpencil-godot.json` manifest; atomic staging + conflict refusal if hand-edited without `--force`, matching `packages/cli/src/commands/export/storybook/index.ts:124-220`). Game code instances `app_button.tscn` inside its own gameplay scenes and connects to its typed signals and `@export` props.
   - **Pattern B — Scene Inheritance (`*_base.tscn`):** OpenPencil regenerates `app_button_base.tscn` + `app_button_base.gd`. A one-time scaffolded `app_button.tscn` uses `[node name="AppButton" instance=ExtResource("base")]` and `extends AppButtonBase`—never touched again on re-export! All layout/theme updates flow into the inherited scene automatically. *(Godot 4.8 `d952ac856`, `packed_scene.cpp:226, 304` improves Pattern B reliability by deferring `NodePath` property resolution until the inherited scene is fully instantiated.)*
   - **Pattern C — Manifest-Protected Direct Files (for Code panel copy & quick export):** Emits clean `app_button.tscn` + `app_button.gd` without `_base` indirection; manifest refuses to clobber untracked or user-modified files.
5. **C# (`.cs`) Future Extensibility:**
   - Because `packages/godot` builds a language-neutral `GodotComponentIR` (node tree, `Theme` variations, exported property descriptors, state/variant dispatch table, signals), adding a C# emitter (`godot-csharp`, emitting `[Tool]`, `public partial class`, `[Export]`, `[Signal]`, PascalCase lifecycle `_Ready()`) later requires only swapping the script printer module—zero changes to `.tscn`, `.tres`, layout, styling, or IR!

### 3.9 Motion & Transitions

Verified from `scene/animation/tween.h`, `scene/animation/tween.cpp:457-474`, `scene/animation/easing_equations.h:417-444`, `scene/resources/animation.cpp:504-795`, `scene/resources/animation_library.cpp:129-173`, `scene/animation/animation_mixer.cpp:69-133` ([Tween](https://docs.godotengine.org/en/stable/classes/class_tween.html), [Animation](https://docs.godotengine.org/en/stable/classes/class_animation.html), [AnimationPlayer](https://docs.godotengine.org/en/stable/classes/class_animationplayer.html)):

- **Behaviour transitions (`packages/scene-graph/src/behaviours/transition.ts`):**
  - OpenPencil supports `LINEAR`, `IN_CUBIC`/`EASE_IN`, `OUT_CUBIC`, `INOUT_CUBIC`, `IN_BACK_CUBIC`, `OUT_BACK_CUBIC`, `INOUT_BACK_CUBIC`, `CUSTOM_CUBIC` (`x1,y1,x2,y2`), `HOLD`, and 6 spring curves (`Spring { stiffness, damping, mass }`) (`packages/scene-graph/src/variables/easing.ts:8-36`).
  - **Preset mapping to Godot `Tween`:**
    - `LINEAR` → `TRANS_LINEAR (0)`
    - `IN_CUBIC` / `EASE_IN` → `TRANS_CUBIC (7)` + `EASE_IN (0)`
    - `OUT_CUBIC` → `TRANS_CUBIC (7)` + `EASE_OUT (1)`
    - `INOUT_CUBIC` → `TRANS_CUBIC (7)` + `EASE_IN_OUT (2)`
    - `*_BACK_CUBIC` → `TRANS_BACK (10)` + corresponding `EaseType`
    - `HOLD` → `0.0` duration / immediate set
  - **CRITICAL `TRANS_SPRING` & `CUSTOM_CUBIC` caveat (verified unchanged in 4.8):** Godot's `Tween.TRANS_SPRING (11)` (`tween.h:84-98`, `easing_equations.h:417-423`) is still a **fixed hardcoded formula** (`(sin(t*PI*(0.2 + 2.5*t^3))*(1-t)^2.2 + t)*(1 + 1.2*(1-t))`) with **zero spring parameters**! And `Tween` still has no `TRANS_BEZIER`.
    - For approximate transitions: map springs to `TRANS_SPRING` + `EASE_OUT` with `springSettleTime(spring)` duration (and emit a fidelity note).
    - For exact `CUSTOM_SPRING` / `CUSTOM_CUBIC`: drive via `tween.tween_method(...)` with a 15-line GDScript analytical spring/cubic-bezier evaluator (mirroring `packages/scene-graph/src/variables/easing.ts:157-178, 232-260`).
- **Keyframe timelines (`SceneNode.keyframeTracks`, `timeline`, `motionPresets`):**
  - Emit an `AnimationPlayer` child node referencing an `AnimationLibrary` sub-resource (`libraries/&"" = SubResource("AnimationLibrary_main")`, `animation_mixer.cpp:133`), whose `_data = { &"default": SubResource("Animation_main") }` (`animation_library.cpp:173`).
  - `Animation` sub-resource tracks (`animation.h:62-69`, `animation.cpp:673-795`):
    - `tracks/0/type = "value"` (for `modulate`, `size`, `position`, `rotation`, `scale` — or on Godot 4.7+, **`offset_transform_position`, `offset_transform_rotation`, `offset_transform_scale`** so animated children inside `Container`s never fight layout!), with `tracks/0/keys = { "times": PackedFloat32Array(...), "transitions": PackedFloat32Array(...), "update": 0, "values": [...] }`. On Godot 4.8+, `Animation` also adds **`INTERPOLATION_MAKIMA (5)`** and **`INTERPOLATION_MAKIMA_ANGLE (6)`** (`587f3b231`) for overshoot-free smooth spline interpolation on multi-keyframe value tracks.
    - For exact custom cubic-bezier scalar tracks (`opacity`, `offset_transform_rotation`), Godot's **`tracks/0/type = "bezier"`** (`animation.cpp:750-794`) natively supports 2D cubic Bezier handles (`times` + 5-float-per-key `points` array `[value, in_x, in_y, out_x, out_y]`)!
    - Set `autoplay = "default"` when `timeline.autoplay` is true, and `loop_mode = 1` (`LOOP_LINEAR`, `animation.cpp:454`) when `timeline.loop` is true.
    - Remember sign flip: OpenPencil `motion/rotation` is counterclockwise (`motion/keyable.ts:43-44`), so Godot clockwise radians = `deg_to_rad(node.rotation - track)`.

### 3.10 Testing & Headless Verification

Verified from Godot `4.8.0-rc` `main/main.cpp:649, 1648-1652, 4413-4436, 5205-5253` (unchanged behavior from `4.7.2-stable`, only `--clear-shader-cache` added in `211ed844b`; [Command line tutorial](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html)):

- **Exact CLI flags:**
  - `godot --headless --path <project_dir> --import` (`main.cpp:1648-1652, 5215-5217`): imports assets, generates `.godot/` cache & `.uid` sidecars, quits after 1 frame.
  - `godot --headless --path <project_dir> --script res://ui/app_button.gd --check-only` (`main.cpp:4417-4419`): parses & type-checks a GDScript file (`script_res->is_script_valid()`) and exits `0` (`EXIT_SUCCESS`) if valid, `1` (`EXIT_FAILURE`) if invalid!
  - **CRITICAL `--quit` exit-0 quirk (unchanged in 4.8, `main.cpp:5207-5212`):** Running `godot --headless --path <dir> --quit res://scene.tscn` exits **`0` even when attached scripts print `SCRIPT ERROR:` or `.tscn` has broken `ExtResource` references**, because `quit_after = 1` simply terminates the main loop without setting `OS::set_exit_code(EXIT_FAILURE)`!
- **Two-tier verification strategy for OpenPencil:**
  1. **Always-on Bun unit tests (no Godot binary required):**
     - Structural & grammar parser tests (a small TypeScript `.tscn`/`.tres` parser in `packages/godot/tests/` verifying section ordering, valid `ExtResource`/`SubResource` ID closure, `format=3`, integer OpenType tags, balanced brackets, no reserved `class_name` collisions, and deterministic snapshot tests).
  2. **Optional Godot headless CI / local smoke test:**
     - Run `godot --headless --path <tmp_project> --import` followed by a `SceneTree` verification runner (`godot --headless --path <tmp_project> --script res://verify.gd`) that:
       1. Loads every generated `.tres`, `.gd`, and `.tscn` via `ResourceLoader.load()` and fails (`quit(1)`) on `null` or `!script.can_instantiate()`.
       2. Instantiates every `PackedScene`, adds it to `root`, exercises every `@export` variant/boolean/text setter, asserts zero layout NaNs / unexpected minimum sizes, and calls `quit(0)`.
       3. In CI, also scans `stderr` for `Parse Error:` / `SCRIPT ERROR:` / `ERROR:` and fails the job if any appear!

---

## 4. Concrete Verified Output Examples

Below is a realistic OpenPencil component set **`AppButton`** (`behaviour: button`, `Variant = Primary | Secondary`, `State = Default | Hover | Pressed | Focus | Disabled`, `TEXT` prop `Label = "Continue"`, `BOOLEAN` prop `Show Icon = true`, bound to `Light` / `Dark` variable modes, with a `16px` icon + label in a horizontal auto-layout frame). Every property name, enum integer, `StringName`, and OpenType integer tag below is verified against Godot `4.8.0-rc` & `4.7.2-stable` C++ source.

### 4.1 `res://ui/themes/theme_light.tres` (and sibling `theme_dark.tres`)

```ini
[gd_resource type="Theme" format=3]

[ext_resource type="FontFile" path="res://ui/assets/fonts/InterVariable.ttf" id="1_font"]

[sub_resource type="FontVariation" id="FontVariation_inter_500"]
base_font = ExtResource("1_font")
variation_opentype = {
2003265652: 500
}

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_primary_normal"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.145098, 0.388235, 0.921569, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_primary_hover"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.113725, 0.305882, 0.847059, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_primary_pressed"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.117647, 0.25098, 0.686275, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_primary_disabled"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.576471, 0.639216, 0.721569, 0.5)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_focus"]
draw_center = false
border_width_left = 2
border_width_top = 2
border_width_right = 2
border_width_bottom = 2
border_color = Color(0.231373, 0.509804, 0.964706, 1)
corner_radius_top_left = 10
corner_radius_top_right = 10
corner_radius_bottom_right = 10
corner_radius_bottom_left = 10
expand_margin_left = 2.0
expand_margin_top = 2.0
expand_margin_right = 2.0
expand_margin_bottom = 2.0

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_secondary_normal"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.945098, 0.960784, 0.976471, 1)
border_width_left = 1
border_width_top = 1
border_width_right = 1
border_width_bottom = 1
border_color = Color(0.796078, 0.835294, 0.882353, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_secondary_hover"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.886275, 0.909804, 0.941176, 1)
border_width_left = 1
border_width_top = 1
border_width_right = 1
border_width_bottom = 1
border_color = Color(0.580392, 0.639216, 0.721569, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_secondary_pressed"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.796078, 0.835294, 0.882353, 1)
border_width_left = 1
border_width_top = 1
border_width_right = 1
border_width_bottom = 1
border_color = Color(0.580392, 0.639216, 0.721569, 1)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[sub_resource type="StyleBoxFlat" id="StyleBoxFlat_secondary_disabled"]
content_margin_left = 16.0
content_margin_top = 10.0
content_margin_right = 16.0
content_margin_bottom = 10.0
bg_color = Color(0.945098, 0.960784, 0.976471, 0.5)
border_width_left = 1
border_width_top = 1
border_width_right = 1
border_width_bottom = 1
border_color = Color(0.796078, 0.835294, 0.882353, 0.5)
corner_radius_top_left = 8
corner_radius_top_right = 8
corner_radius_bottom_right = 8
corner_radius_bottom_left = 8

[resource]
default_font = ExtResource("1_font")
default_font_size = 14
AppButtonPrimary/base_type = &"Button"
AppButtonPrimary/colors/font_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/font_disabled_color = Color(1, 1, 1, 0.6)
AppButtonPrimary/colors/font_focus_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/font_hover_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/font_pressed_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/icon_disabled_color = Color(1, 1, 1, 0.6)
AppButtonPrimary/colors/icon_focus_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/icon_hover_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/icon_normal_color = Color(1, 1, 1, 1)
AppButtonPrimary/colors/icon_pressed_color = Color(1, 1, 1, 1)
AppButtonPrimary/constants/h_separation = 8
AppButtonPrimary/font_sizes/font_size = 14
AppButtonPrimary/fonts/font = SubResource("FontVariation_inter_500")
AppButtonPrimary/styles/disabled = SubResource("StyleBoxFlat_primary_disabled")
AppButtonPrimary/styles/focus = SubResource("StyleBoxFlat_focus")
AppButtonPrimary/styles/hover = SubResource("StyleBoxFlat_primary_hover")
AppButtonPrimary/styles/normal = SubResource("StyleBoxFlat_primary_normal")
AppButtonPrimary/styles/pressed = SubResource("StyleBoxFlat_primary_pressed")
AppButtonSecondary/base_type = &"Button"
AppButtonSecondary/colors/font_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/font_disabled_color = Color(0.058824, 0.090196, 0.164706, 0.45)
AppButtonSecondary/colors/font_focus_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/font_hover_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/font_pressed_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/icon_disabled_color = Color(0.058824, 0.090196, 0.164706, 0.45)
AppButtonSecondary/colors/icon_focus_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/icon_hover_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/icon_normal_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/colors/icon_pressed_color = Color(0.058824, 0.090196, 0.164706, 1)
AppButtonSecondary/constants/h_separation = 8
AppButtonSecondary/font_sizes/font_size = 14
AppButtonSecondary/fonts/font = SubResource("FontVariation_inter_500")
AppButtonSecondary/styles/disabled = SubResource("StyleBoxFlat_secondary_disabled")
AppButtonSecondary/styles/focus = SubResource("StyleBoxFlat_focus")
AppButtonSecondary/styles/hover = SubResource("StyleBoxFlat_secondary_hover")
AppButtonSecondary/styles/normal = SubResource("StyleBoxFlat_secondary_normal")
AppButtonSecondary/styles/pressed = SubResource("StyleBoxFlat_secondary_pressed")
```

*(Note: `theme_dark.tres` emits the exact same variation names `AppButtonPrimary` and `AppButtonSecondary` with Dark-mode colors resolved via `resolveInModes()`, so `get_tree().root.theme = preload("res://ui/themes/theme_dark.tres")` switches every `AppButton` instantaneously at runtime.)*

### 4.2 `res://ui/components/app_button.tscn`

Shown using Godot's native `Button` (single label + single icon). For compound buttons with multi-node children (badges, two-line text, slots), the emitter uses a `PanelContainer` root + `HBoxContainer` content + full-rect `Button` hit target sharing the exact same `AppButtonPrimary`/`AppButtonSecondary` theme items.

```ini
[gd_scene format=3]

[ext_resource type="Script" path="res://ui/components/app_button.gd" id="1_script"]
[ext_resource type="Texture2D" path="res://ui/assets/icons/arrow_right.svg" id="2_icon"]

[node name="AppButton" type="Button"]
custom_minimum_size = Vector2(0, 40)
theme_type_variation = &"AppButtonPrimary"
text = "Continue"
icon = ExtResource("2_icon")
script = ExtResource("1_script")
```

### 4.3 `res://ui/components/app_button.gd`

```gdscript
@tool
extends Button

const _DEFAULT_ICON: Texture2D = preload("res://ui/assets/icons/arrow_right.svg")
const _VARIANT_THEMES: Dictionary[String, StringName] = {
	"Primary": &"AppButtonPrimary",
	"Secondary": &"AppButtonSecondary",
}

@export_group("Appearance")
@export_enum("Primary", "Secondary") var variant: String = "Primary":
	set(value):
		variant = value
		if is_node_ready():
			_apply_state()

@export_group("Content")
@export var label: String = "Continue":
	set(value):
		label = value
		if is_node_ready():
			_apply_state()

@export var show_icon: bool = true:
	set(value):
		show_icon = value
		if is_node_ready():
			_apply_state()

func _ready() -> void:
	_apply_state()

func _apply_state() -> void:
	theme_type_variation = _VARIANT_THEMES.get(variant, &"AppButtonPrimary")
	text = label
	icon = _DEFAULT_ICON if show_icon else null
```

*(Note: Typed `Dictionary[String, StringName]` requires Godot 4.4+; `is_node_ready()` prevents crashes when `PackedScene::instantiate()` fires `@export` setters before `_ready()` per `packed_scene.cpp:494`; `disabled` is already an inherited `@export` property on `BaseButton`, so no duplicate property is needed; `pressed` signal is inherited directly from `BaseButton`.)*

---

## 5. Architecture Recommendation, Extraction Plan & Roadmap

### 5.1 Package Architecture: Dedicated `packages/godot` (`@open-pencil/godot`)

Do **not** place Godot generation inside `packages/dom-css`:
- `packages/dom-css` owns DOM/CSS/HTML/JSX/Tailwind projection (`packages/dom-css/AGENTS.md:1-10`) and pulls CSSOM/Tailwind/css-tree dependencies.
- Projecting `SceneGraph → CSS → Godot` would destroy Figma geometry (`layoutSizingHorizontal`, `strokeAlign`, `strokesIncludedInLayout`, `independentCorners`, `variableModes`, `BEHAVIOUR_CONTRACTS`).

Instead, create **`packages/godot` (`@open-pencil/godot`)**:
- **Dependencies:** `@open-pencil/scene-graph` (peer) and `@open-pencil/std` + `es-toolkit` only. **Zero DOM, zero CSS, zero Node built-ins, `ES2023` lib**—100% browser-safe for the Code panel and headless-safe for CLI/MCP.
- **Injected Core services (dependency inversion):** Takes optional `exportVectorSVG?: (graph: SceneGraph, node: SceneNode) => string | null` and `measureFontLineHeight?: (family: string, size: number, weight: number) => number | null`, injected by `@open-pencil/core/io` (mirroring `vectorElement` in `packages/core/src/io/formats/html/vectors.ts`).
- **Internal module structure (`packages/godot/src/`):**
  - `ir/` — `GodotSceneIR`, `GodotNodeIR`, `GodotThemeIR`, `GodotComponentIR`, `GodotExportWarning`
  - `layout/` — `SceneNode` constraints, auto layout, sizing, margins, spacers, `4.4–4.8` version gating
  - `style/` — `StyleBoxFlat` / `StyleBoxTexture` / `StyleBoxLine` / `StyleBoxEmpty`, gradients, shadows, warnings
  - `typography/` — `Label` / `RichTextLabel` BBCode, `FontVariation` (integer OpenType tags), line spacing
  - `behaviours/` — 22 `BEHAVIOUR_KINDS` + `OVERLAY_KINDS` + `LISTING_PARTS` + `invalid` + AccessKit
  - `components/` — variant prop extraction, `drawsAsMain` sub-scene instancing, slots, exposed props
  - `tokens/` — `VariableCollection` modes → `Theme` `.tres` + `tokens.gd`
  - `motion/` — `Tween` transitions + `AnimationPlayer` / `AnimationLibrary` / `Animation` tracks
  - `emit/` — deterministic `.tscn`, `.tres`, `.gd`, `.gdshader` printers (`Variant` formatter matching `variant_parser.cpp`)
  - `index.ts` — public API: `layerGodotComponents()`, `exportGodotProject()`, `exportGodotThemes()`

### 5.2 Exact Extraction Plan (`packages/dom-css` → `@open-pencil/scene-graph`)

Move these 100% pure SceneGraph helpers out of `packages/dom-css` (0.x direct move with no shims, per `AGENTS.md`):
1. `packages/dom-css/src/behaviours/args.ts` → `packages/scene-graph/src/behaviours/args.ts`
2. `packages/dom-css/src/behaviours/controls.ts` → `packages/scene-graph/src/behaviours/controls.ts`
3. `packages/dom-css/src/behaviours/roles.ts` → `packages/scene-graph/src/behaviours/roles.ts`
4. `packages/dom-css/src/behaviours/states/conditions.ts` (+ `StateCondition` type) → `packages/scene-graph/src/behaviours/conditions.ts`
5. `packages/dom-css/src/export/components/overlays/placement.ts` (`placementOf`, `placementByProperty`, `OverlayPlacement`, `OverlaySide`, `PlacementByProperty`) → `packages/scene-graph/src/behaviours/placement.ts`
6. `packages/dom-css/src/export/components/drawn.ts` (`drawsAsMain`) + `ownerVariants` (`states/model.ts:117-120`) + `ownerId` & `shownText` (`references.ts:84-107`) + `layerKind` (`states/layers.ts:46-55`) → `packages/scene-graph/src/components/`

Update `packages/scene-graph/package.json` + `tsdown.config.ts`, update imports in `packages/dom-css` and `packages/vue`, and add a breaking changelog fragment only if any public `@open-pencil/dom-css/export` symbol moves (`changes/README.md`).

### 5.3 OpenPencil UI, CLI, and MCP Integration Points

1. **Core Unified Codegen (`packages/core/src/io/code.ts`):**
   - Extend `CODE_FRAMEWORKS = ['vue', 'react', 'html', 'godot'] as const` (or keep `layerCode()` dispatching `'godot'` to `@open-pencil/godot` with `exportVectorSVG` wired to `renderNodeSVGElement`).
   - Add Godot styling mode (`'theme' | 'inline'`) cleanly without conflating with CSS/Tailwind (`ComponentStyling`).
2. **App Code Panel (`src/app/code/templates.ts`, `generated.ts`, `src/components/CodePanel.vue`, `CodeEditor.vue`):**
   - Add `'godot'` to `CodeSource`, `sourceOptions`, and `readOnly`.
   - In `generated.ts:componentFiles()`, format `.tscn`/`.tres`/`.gd` headers with `# <path>` and `.gdshader` with `// <path>`.
   - Hide CSS/Tailwind segmented control when `source === 'godot'` (or show `Theme (.tres)` / `Inline` toggle).
   - Add a lightweight CodeMirror language fallback for `.tscn`/`.gd` in `CodeEditor.vue:111-124`.
3. **CLI (`packages/cli/src/commands/export/`):**
   - Add `'godot'` to `COMPONENT_FORMATS` (`components.ts:17`) for quick folder export (`open-pencil export design.fig -f godot --node <id> -o ./ui`).
   - Add project-sync mode (`packages/cli/src/commands/export/godot/` mirroring `storybook/`): `--res-prefix res://ui`, `--godot-version 4.8`, `--watch`, atomic staging, `.openpencil-godot.json` Valibot manifest, **explicitly preserving Godot's `.uid` and `.import` files**.
4. **MCP (`packages/core/src/tools/codegen/code.ts`, `tokens.ts`):**
   - Adding `'godot'` to `CODE_FRAMEWORKS` automatically exposes Godot generation in `export_code` across MCP, AI chat, and WebMCP!
   - Optionally add `'godot'` format to `export_design_tokens` (`tokens.ts:53-86`) to emit `Theme` `.tres` + `tokens.gd` directly.

### 5.4 Key Open Decisions Needed Before Implementation

1. **Default target Godot version:** Default to **`4.8`** (upcoming stable / `4.8-rc2`, unlocking `SIZE_MAXIMIZE`, `BoxContainer.reverse_sort`, `TabBar.tab_sizing`, `click_margin`, `scrollbar_margin_*`, `grabber_max_size`, `SpinBox.format`, `icon_max_width`, and 4.7's `custom_maximum_size`/`offset_transform_*`/`FILL_CONIC`), **`4.7`** (current released stable), or **`4.5`** (maximum compatibility across active 4.5–4.8 studios), with `--godot-version` flag for the others?
2. **User-code preservation strategy for CLI sync:** Default to **Generated View + User Controller** (manifest-protected `app_button.tscn` + `app_button.gd`) or **Scene Inheritance** (`app_button_base.tscn` + one-time scaffolded `app_button.tscn`)?
3. **Button & interactive control fidelity vs idiomatic native nodes:** For `button`/`switch`/`checkbox`, prefer **faithful container wrappers** (100% layout parity via `PanelContainer` + `BaseButton` overlay) or **idiomatic native nodes** (`Button`/`CheckButton`/`CheckBox`) whenever structurally representable, with an explicit config toggle?
4. **UID generation policy:** Omit `uid="..."` by default (zero warnings, Godot generates on `--import` / editor open) or offer `--generate-uids` (deterministic base-34 UIDs + `.gd.uid` sidecars for standalone projects)?
5. **Scrollable containers:** Should OpenPencil add an explicit scroll property (`overflowDirection`) to `SceneNode` first, or keep `ScrollContainer` limited to `select`/`dropdownMenu` viewports in v1?

### 5.5 Phased Implementation Roadmap

- **Phase 1 — Foundation & Static Scenes (`packages/godot` + Code Panel):**
  - Extract pure SceneGraph helpers from `packages/dom-css` → `@open-pencil/scene-graph`.
  - Build `packages/godot` IR + `.tscn`/`.tres` serializers (`format=3`, no `load_steps`, integer OpenType tags, structured warnings).
  - Map frames, constraints, auto layout (`HBox`/`VBox`/`Margin`/`Panel`/`Flow`/`Grid`/`AspectRatio`), `StyleBoxFlat` (incl. `strokesIncludedInLayout` & `expand_margin` math), `Label` + `RichTextLabel` BBCode, `TextureRect` (images + injected SVG export), `4.7+` `custom_maximum_size` + `pivot_offset_ratio`, and `4.8` `SIZE_MAXIMIZE` + `BoxContainer.reverse_sort`.
  - Wire `'godot'` into `layerCode()`, `CodePanel.vue`, and `export_code` MCP tool + Bun parser/snapshot test suite.
- **Phase 2 — Components, Variants, Slots, Instances & CLI Sync:**
  - Emit `@tool` `.gd` scripts (`@export`, string-backed `@export_enum`, `is_node_ready()` guards, `%UniqueName`, reserved-class-safe `class_name`).
  - Emit `instance=ExtResource(...)` for `drawsAsMain` instances and `%SlotName` + `PackedScene` slots.
  - Ship `open-pencil export -f godot` CLI with `--res-prefix`, `--godot-version`, asset extraction, Valibot manifest, atomic staging, `.uid`/`.import` preservation, and `--watch`.
- **Phase 3 — Variable Modes (`Theme` `.tres`), All 22 Behaviours & AccessKit:**
  - Emit per-mode `Theme` `.tres` + `theme_type_variation`s + `tokens.gd`.
  - Map all 22 `BEHAVIOUR_KINDS`, 6 `OVERLAY_KINDS`, `LISTING_PARTS`, `invalid` variation swapping, and Godot 4.5+ AccessKit `accessibility_*` bindings.
- **Phase 4 — Motion, Effects Shaders & Headless Godot CI:**
  - Emit `Tween` state transitions (with analytical spring/cubic-bezier helper option) and `AnimationPlayer` + `AnimationLibrary` (`offset_transform_*` on 4.7+, `TYPE_BEZIER` scalar tracks).
  - Emit optional `.gdshader` for `BACKGROUND_BLUR` (sibling `BackBufferCopy` pattern), rounded/diamond gradients, and `INNER_SHADOW`.
  - Add optional `godot --headless --import` + custom `SceneTree` verification runner in CI.

---

## Appendix A: Major Corrections & Additions vs Prior Draft

1. **Fixed broken `FontVariation.variation_opentype` syntax:** Prior draft emitted `{ "wght": fontWeight }`, which **silently fails** in Godot (`modules/text_server_adv/text_server_adv.cpp:808-818, 2128-2136, 6019-6026`; `scene/resources/font.cpp:2408-2425`). Corrected to 32-bit OpenType integer tags (`{ 2003265652: fontWeight }`).
2. **Fixed wrong `ResourceUID` base encoding:** Prior draft claimed base-36; `core/io/resource_uid.cpp:42-53` proves Godot uses **base-34** (`a`–`y`, `0`–`8`, omitting `'z'` and `'9'`).
3. **Updated Godot baseline to `4.7.2-stable` & corrected 4.5–4.7 capabilities:** Prior draft had no Godot version matrix and wrongly claimed Godot lacks `maxWidth`/`maxHeight` (added in **4.7** as `Control.custom_maximum_size` + `propagate_maximum_size`), lacks auto-updating resize pivots (added in **4.6** as `Control.pivot_offset_ratio`), lacks container-safe transform animation (added in **4.7** as `offset_transform_*`), lacks conic/angular gradients (added in **4.7** as `GradientTexture2D.FILL_CONIC`), and missed **`FoldableContainer` (4.5)**, **AccessKit `accessibility_*` (4.5)**, **`DPITexture` (4.5)**, **`LabelSettings` stacked outlines/shadows (4.5)**, and **`load_steps` removal (4.6)**.
4. **Fixed dead docs URL:** `contributing/development/file_formats/tscn.html` is 404; live URL is `engine_details/file_formats/tscn.html`.
5. **Captured OpenPencil's unified `layerCode()` + `export_code` + `COMPONENT_FORMATS` + `tailwind-variants` architecture:** Prior draft missed `packages/core/src/io/code.ts`, `packages/core/src/tools/codegen/code.ts`, `packages/cli/src/commands/export/components.ts`, and `packages/dom-css/src/export/components/tailwind-variants/`, and only audited a subset of extractable `dom-css` files (missing `controls.ts`, `roles.ts`, `conditions.ts`, `overlays/placement.ts`).
6. **Corrected OpenPencil `SceneNode` scrollability assumption & `AGENTS.md` compliance:** Confirmed `SceneNode` has no `overflowDirection` field today, removed layer-name heuristic button detection in favor of non-heuristic structural/explicit modes, and verified `Tween.TRANS_SPRING` is a hardcoded trig curve (`easing_equations.h:417-423`), `@export` setter execution order (`packed_scene.cpp:423-544`), `StyleBox::get_margin()` / `strokesIncludedInLayout` math, `BackBufferCopy` `Node2D` sibling rule, and `godot --headless --quit` exit-0 behavior (`main/main.cpp:4368-4392, 5157-5204`).
7. **Upgraded target baseline to Godot `4.8` (`4.8-rc2` / `master` `5ba7e0ac4`):** Audited all diffs since `4.7-stable` (`5b4e0cb0f`), documenting `Control.SIZE_MAXIMIZE`, `BoxContainer.reverse_sort`, `Theme` `DATA_TYPE_SOUND` + `Control.play_theme_sound()`, `Label`/`RichTextLabel` `resize_font_to_fit` + `resource_access_flags` + adjacent-span shaping, `TabBar`/`TabContainer` `tab_sizing`, `BaseButton` `click_margin`, `ScrollContainer` `scrollbar_margin_*`, `SpinBox.format` (deprecating `prefix`/`suffix`) + `icon_max_width`, `Slider` `grabber_max_size`, `FoldableContainer` `icon_max_width`, `PopupMenu` indeterminate items, `Animation.INTERPOLATION_MAKIMA`, GDScript `@export_enum` `StringName` + `ONREADY_WITH_CAST` warning + disallowed string comments, `PackedScene` inherited `NodePath` deferral, and ThorVG `1.1.3`—while confirming no changes in `StyleBox*`, `.tscn` `FORMAT_VERSION` (scene-metadata bump reverted), `FontVariation.variation_opentype`, `Tween`, `DPITexture`, or `--headless`/`--quit` exit codes.

---

## Primary Sources Cited

### OpenPencil Codebase (`/Users/vk/repos/open-pencil` @ `28d96db99`)
- `AGENTS.md`, `packages/scene-graph/AGENTS.md`, `packages/dom-css/AGENTS.md`, `packages/core/AGENTS.md`, `packages/cli/AGENTS.md`, `packages/mcp/AGENTS.md`, `src/AGENTS.md`
- `packages/docs/development/behaviours-and-preview.md` (L1–70), `packages/docs/development/roadmap.md` (L1–234)
- `packages/scene-graph/src/types.ts` (L138–503, L812–1414), `behaviours/{kinds,schema,model,listing,layers,transition}.ts`, `layout/sizing.ts`, `components/{properties,variants,exposure}.ts`, `slots/{frames,content}.ts`, `motion/{types,keyable}.ts`, `shaders/schema.ts`, `variables/{resolution,easing}.ts`, `text/{lengths,auto-resize,direction}.ts`, `icons/model.ts`
- `packages/dom-css/src/behaviours/{args,controls,roles,reset,transition}.ts`, `behaviours/states/{model,layers,conditions,types}.ts`, `export/components/{model,properties,drawn,references,styling,buttons,fields,groups,layers,repeats,tree}.ts`, `export/components/overlays/{index,placement,trigger}.ts`, `export/components/tailwind-variants/index.ts`, `export/storybook/names.ts`
- `packages/core/src/io/{code,registry,types,formats}.ts`, `io/formats/html/{components,vectors}.ts`, `io/formats/svg/export.ts`, `tools/codegen/{code,tokens}.ts`
- `packages/cli/src/commands/export/{index,components}.ts`, `export/storybook/{index,manifest}.ts`
- `packages/mcp/src/tool/registration.ts`
- `src/app/code/{templates,generated,styling}.ts`, `src/app/shell/support/baseline.ts`, `src/components/CodePanel.vue`, `src/components/code-editor/CodeEditor.vue`

### Godot Engine C++ Source (`github.com/godotengine/godot` @ `master` `5ba7e0ac4` (`4.8.0-rc` / `4.8-rc2`), diffed vs `4.7-stable` `5b4e0cb0f`, cross-checked vs `4.4`–`4.7.2-stable`)
- `version.py` (`4.8.0-rc`), `scene/register_scene_types.cpp`
- `scene/resources/resource_format_text.h` (L41–50), `scene/resources/resource_format_text.cpp` (L429–535, L1135–1200, L1798–2160; reverts `9212719be`, `de1183eb0`)
- `core/io/resource_uid.cpp` (L42–150), `core/io/resource_loader.cpp` (L1428–1440), `editor/file_system/editor_file_system.cpp` (L944–950, L1384–1396)
- `core/variant/variant_parser.cpp` (L2039–2050, L2144–2157, L2480–2492)
- `scene/resources/theme.h` (L65, L213–223), `scene/resources/theme.cpp` (L38–179, L958–1083, L1916–1918; `95f99f958`, `1a306ae69`), `scene/theme/theme_owner.cpp` (L228–262)
- `scene/gui/control.h` (L60–179, L234–316, L628–690, L753, L793–794; `14dd3c714`, `041408851`, `d5f5ac61b`, `5bd82825f`), `scene/gui/control.cpp` (L324–368, L675–679, L745–753, L1695–1698, L1784–1818, L3701–3721, L4907–5033, L5404–5406; `02d671b3d`, `0ba632d51`, `1682361a5`), `scene/gui/container.cpp` (L104–110, L217–235)
- `scene/main/canvas_item.h` (L74–84), `scene/main/node.cpp` (L1444–1467), `scene/2d/back_buffer_copy.h` (L39–48)
- `scene/gui/{box_container,flow_container,grid_container,scroll_container,aspect_ratio_container,foldable_container,tab_bar,tab_container,base_button,spin_box,slider,popup_menu,texture_rect,label,rich_text_label}.h`, `scene/gui/box_container.cpp` (L95–106, L231, L336–342; `e0a18ffc7`, `14dd3c714`, `04e5ca390`), `scene/gui/button.cpp` (L39–84); 4.8 commits `290ff5adc`, `ac5d2eb75`, `81007a82f`, `16896909e`, `18a86e388`, `0fb88667e`, `1a0d5d8c9`, `78ec39f8f`, `825c4fe1c`, `6969b0011`, `76fd24073`
- `scene/resources/style_box.h` (L38–81), `scene/resources/style_box.cpp` (L79–87), `scene/resources/style_box_flat.h` (unchanged vs 4.7), `scene/resources/style_box_flat.cpp` (L40–43, L447–610, L698–735; `1e9ea17be`), `scene/resources/{style_box_texture,style_box_line,gradient_texture,canvas_item_material,label_settings,dpi_texture}.h` (all unchanged in 4.8)
- `scene/resources/font.h` (L429–477), `scene/resources/font.cpp` (L2417–2445, L2943–2971, L3146–3153), `modules/text_server_adv/text_server_adv.cpp` (L812, L2135–2160, L6067–6077, L7026–7088; `f94be4b0c`)
- `servers/text/text_server.h` (L98–135), `modules/svg/image_loader_svg.cpp`, `modules/svg/SCsub`, `thirdparty/thorvg/inc/config.h` (`1.1.3`, `edc166b0e`), `thirdparty/thorvg/src/loaders/svg/{tvgSvgLoader,tvgSvgBuilder}.cpp`
- `scene/resources/packed_scene.cpp` (L226, L304, L423–544; `d952ac856`), `modules/gdscript/doc_classes/@GDScript.xml` (L406–433, L601–623; `1e5e3c7ee`), `modules/gdscript/gdscript_linter.cpp` (L83–97; `a38846d38`), `modules/gdscript/gdscript_parser.cpp` (`4e7388953`)
- `scene/animation/tween.h` (L84–105), `scene/animation/tween.cpp` (L457–474), `scene/animation/easing_equations.h` (L417–444), `scene/resources/animation.h` (L62–69; `587f3b231`), `scene/resources/animation.cpp` (L454–795), `scene/resources/animation_library.cpp` (L129–173), `scene/animation/animation_mixer.cpp` (L69–133)
- `main/main.cpp` (L649, L1648–1652, L4413–4436, L5205–5253; `211ed844b`, `3262dce59`)
- `doc/classes/{Control,CanvasItem,BackBufferCopy,Theme,StyleBoxFlat,FontVariation,Label,LabelSettings,RichTextLabel,TextureRect,DPITexture,Button,BaseButton,CheckBox,CheckButton,LineEdit,TextEdit,SpinBox,Slider,Range,ProgressBar,TabContainer,TabBar,FoldableContainer,OptionButton,MenuButton,PopupMenu,PopupPanel,AcceptDialog,Window,Separator,ScrollContainer,BoxContainer,Animation}.xml`

### Official Godot 4 Documentation (`docs.godotengine.org/en/latest/` [4.8] & `/en/stable/` [4.7] — all verified HTTP 200)
- **Godot 4.8 (`en/latest/`):** [Control](https://docs.godotengine.org/en/latest/classes/class_control.html), [BoxContainer](https://docs.godotengine.org/en/latest/classes/class_boxcontainer.html), [Theme](https://docs.godotengine.org/en/latest/classes/class_theme.html), [Label](https://docs.godotengine.org/en/latest/classes/class_label.html), [RichTextLabel](https://docs.godotengine.org/en/latest/classes/class_richtextlabel.html), [TabBar](https://docs.godotengine.org/en/latest/classes/class_tabbar.html), [TabContainer](https://docs.godotengine.org/en/latest/classes/class_tabcontainer.html), [SpinBox](https://docs.godotengine.org/en/latest/classes/class_spinbox.html), [Slider](https://docs.godotengine.org/en/latest/classes/class_slider.html), [ScrollContainer](https://docs.godotengine.org/en/latest/classes/class_scrollcontainer.html), [BaseButton](https://docs.godotengine.org/en/latest/classes/class_basebutton.html), [PopupMenu](https://docs.godotengine.org/en/latest/classes/class_popupmenu.html), [FoldableContainer](https://docs.godotengine.org/en/latest/classes/class_foldablecontainer.html), [Animation](https://docs.godotengine.org/en/latest/classes/class_animation.html)
- [TSCN file format](https://docs.godotengine.org/en/stable/engine_details/file_formats/tscn.html)
- [Control](https://docs.godotengine.org/en/stable/classes/class_control.html), [CanvasItem](https://docs.godotengine.org/en/stable/classes/class_canvasitem.html), [Containers](https://docs.godotengine.org/en/stable/tutorials/ui/gui_containers.html), [Size and anchors](https://docs.godotengine.org/en/stable/tutorials/ui/size_and_anchors.html)
- [Theme](https://docs.godotengine.org/en/stable/classes/class_theme.html), [GUI skinning](https://docs.godotengine.org/en/stable/tutorials/ui/gui_skinning.html), [Using the theme editor](https://docs.godotengine.org/en/stable/tutorials/ui/gui_using_theme_editor.html)
- [StyleBoxFlat](https://docs.godotengine.org/en/stable/classes/class_styleboxflat.html), [GradientTexture2D](https://docs.godotengine.org/en/stable/classes/class_gradienttexture2d.html), [CanvasItemMaterial](https://docs.godotengine.org/en/stable/classes/class_canvasitemmaterial.html), [BackBufferCopy](https://docs.godotengine.org/en/stable/classes/class_backbuffercopy.html)
- [CanvasItem shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/shader_reference/canvas_item_shader.html), [Screen-reading shaders](https://docs.godotengine.org/en/stable/tutorials/shaders/screen-reading_shaders.html)
- [FontVariation](https://docs.godotengine.org/en/stable/classes/class_fontvariation.html), [LabelSettings](https://docs.godotengine.org/en/stable/classes/class_labelsettings.html), [RichTextLabel](https://docs.godotengine.org/en/stable/classes/class_richtextlabel.html), [BBCode in RichTextLabel](https://docs.godotengine.org/en/stable/tutorials/ui/bbcode_in_richtextlabel.html)
- [TextureRect](https://docs.godotengine.org/en/stable/classes/class_texturerect.html), [DPITexture](https://docs.godotengine.org/en/stable/classes/class_dpitexture.html), [Importing images](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_images.html)
- [Button](https://docs.godotengine.org/en/stable/classes/class_button.html), [FoldableContainer](https://docs.godotengine.org/en/stable/classes/class_foldablecontainer.html), [OptionButton](https://docs.godotengine.org/en/stable/classes/class_optionbutton.html), [PopupMenu](https://docs.godotengine.org/en/stable/classes/class_popupmenu.html), [PopupPanel](https://docs.godotengine.org/en/stable/classes/class_popuppanel.html), [LineEdit](https://docs.godotengine.org/en/stable/classes/class_lineedit.html), [TextEdit](https://docs.godotengine.org/en/stable/classes/class_textedit.html), [SpinBox](https://docs.godotengine.org/en/stable/classes/class_spinbox.html), [Slider](https://docs.godotengine.org/en/stable/classes/class_slider.html), [ProgressBar](https://docs.godotengine.org/en/stable/classes/class_progressbar.html), [TabContainer](https://docs.godotengine.org/en/stable/classes/class_tabcontainer.html), [TabBar](https://docs.godotengine.org/en/stable/classes/class_tabbar.html), [CheckBox](https://docs.godotengine.org/en/stable/classes/class_checkbox.html), [CheckButton](https://docs.godotengine.org/en/stable/classes/class_checkbutton.html), [AcceptDialog](https://docs.godotengine.org/en/stable/classes/class_acceptdialog.html), [Window](https://docs.godotengine.org/en/stable/classes/class_window.html)
- [Running code in the editor (`@tool`)](https://docs.godotengine.org/en/stable/tutorials/plugins/running_code_in_the_editor.html), [GDScript exports](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_exports.html), [@GDScript](https://docs.godotengine.org/en/stable/classes/class_@gdscript.html), [PackedScene](https://docs.godotengine.org/en/stable/classes/class_packedscene.html), [ResourceUID](https://docs.godotengine.org/en/stable/classes/class_resourceuid.html)
- [Tween](https://docs.godotengine.org/en/stable/classes/class_tween.html), [Animation](https://docs.godotengine.org/en/stable/classes/class_animation.html), [AnimationPlayer](https://docs.godotengine.org/en/stable/classes/class_animationplayer.html), [Command line tutorial](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html)
