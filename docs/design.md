# Design: Lume

The operator UI speaks Lume, idaria's own visual language. The idea is that
light is the material: surfaces read as condensed out of light, and the
agent's attention shows up as accent-tinted illumination, not as flat color.
Four recipes carry it. Surfaces are gradient pairs, borders catch the light on
their top edge, one accent slot glows to mark focus and selection, and corners
stay soft.

Three accent palettes ship, Petrol, Atelier, and Lagoon as the default. The
operator picks one and switches between light and dark from the header. The
operator UI lives in its own repository,
[byte5ai/idaria-admin](https://github.com/byte5ai/idaria-admin), and keeps its
tokens there, so restyling stays a change at the token tier rather than a sweep
through components. This repository keeps only a frozen copy of the tokens as
the source of the stylesheet plugin UIs link
(`middleware/assets/plugin-ui/src/`, ADR 0066 and ADR 0364).

Lume is specified in [byte5ai/idaria-ui](https://github.com/byte5ai/idaria-ui)
under `docs/visual-spec.md`, the same language idaria's canvas app is built on.
The operator UI and the canvas app share one identity.
