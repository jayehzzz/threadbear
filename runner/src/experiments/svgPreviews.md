---
id: svgPreviews
name: SVG previews
title: Give the agent a picture alongside the SVG file path
added: 2026-12-16
on: false
reminder: 745e1823
---

## What it does

Drop an SVG file into the desktop composer or choose it with +. The agent gets a PNG preview and the original file path, so it can see the design and edit the source if it has access to that folder. If the app can’t draw the preview, the path stays in your message. This can happen with SVGs over 4 MB or ones containing text or embedded pictures.

## Lives in

The desktop composer and attachment picker in `desktop/gpui/src/composer*.rs` and `desktop/gpui/native/composer_media.m`, with the preview drawn by `svg_worker.rs` through `fit_picture.rs`.

## Taking it out

Remove SVG handling in the composer and picker, the PNG preview mode in the drawing process, and the corresponding tests and mock setting. Remove this file and regenerate the experiment docs.
