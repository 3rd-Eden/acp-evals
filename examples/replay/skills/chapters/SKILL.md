---
name: chapters
description: Turn a list of audio takes into WebVTT chapters.
when_to_use: >-
  Use for chapter files from take lengths. Skip a request for the total duration alone.
---

Read the takes in order. Keep the source file unchanged.
Start the first chapter at zero. Add each length in milliseconds to get the next cut.

Start the output with `WEBVTT` and a blank line. Write each time range as
`MM:SS.mmm --> MM:SS.mmm`. Use a period before milliseconds.
Put the take title on the next line. Leave a blank line between chapters.
