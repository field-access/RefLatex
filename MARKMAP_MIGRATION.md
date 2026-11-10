# Markmap integration

All cards use the original markmap-lib and markmap-view 0.18.12 loader, including canvases saved with the removed frame renderer. There is no renderer chooser, iframe or separate Map settings popup.

Header buttons provide Tree, Two-sided and Org chart layouts, Classic/Cards/Minimal node themes, linear label width (160–480 px), and collapse/expand all branches. Alt+L changes layout, Ctrl+Alt+M changes node theme, Alt+[ / ] changes label width by 20 px, and Alt+Up/Down folds/unfolds branches. The header depth selector and Alt+0–6 show branches through a chosen level; Show all reveals every branch. Depth and folded paths are saved together. Ctrl-click the width button to reset it; Shift-click reverses width/layout changes.

markmap-layouts.js adapts the pinned original renderer during its existing relayout/render calls. Labels, math, code, images, selection, highlights, fold events, hierarchy colors and camera controls use the same native instance. Two-sided layout balances whole subtrees on both sides; Org chart lays out non-overlapping subtrees beneath their parents. Camera movement and overview do not invoke the adapter.

The updated reading CSS uses 16 px labels scaled by card size, existing font and spacing preferences, soft hierarchy colors, clearer Cards fills with inset borders and centered Minimal label/branch treatments, and readable inline code and tables in light/dark modes. Geometry-changing node styling applies to the native measured label surface, so text remains unclipped. No selection enlargement or glow was added.

Layout, width, node theme and folded paths survive canvas save, recovery, duplication and Markdown/map switching. Previous width/style/layout choices migrate to the original renderer; obsolete renderer choices are discarded. Original-loader content remains supported; V1-only note popovers are not loaded.

Space waits for any active branch render and fits the visible styled map in local SVG units without parsing or rebuilding it, finishing the batched camera's final paint before returning. Focused maps use the canvas width beneath the floating index; Markdown reading still reserves its space. Toggling the navigation tray preserves the index's open/closed choice. The 44 px header (70 px on narrow cards) and flex viewport preserve usable map space. Standalone map windows use the same layout adapter and stylesheet. Desktop work remains paused. No mind-map export feature was added.

Tests use real cached legacy renderer assets in tests/map-focus.cjs. Coverage includes all layouts, non-overlapping labels, Space fit, zoom after arrow navigation, folding, realtime controls, saved setting migration, label containment and dark/light code contrast. Content, navigation, 500-card layout and PDF suites cover the rest of the app.
