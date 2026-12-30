"""Speaker separation in normalized auto-captions.

Real incident (2026-12-30): viewers reported that A/B speaker blocks were
"mixed together" — a question from one speaker was answered inside the same
labelled block, and later labels flipped.

Root cause: YouTube auto-captions sometimes emit the ``>>`` turn marker as a
cue of its own at the end of a line::

    could move. >>
    >> [laughter]
    >> [laughter] >> Did you both stand there ...

``normalize()`` incremented the turn counter for *every* marker, including one
that produced no words (a dangling ``>>`` echoed by the next cue's leading
``>>``). Two increments for one real speaker change flipped the A/B parity, so
every later block got the wrong speaker. Measured on real downloads: 46 of 60
subtitle files had such a double marker (218 occurrences).

These tests pin the fixed behaviour:

* a marker with no words of its own must not advance the turn counter;
* the opening block is labelled even when the source starts with ``>>`` (in
  auto-captions the first cue is marked like any other turn);
* a file with no markers at all keeps ``speaker = None`` on every block;
* labels alternate only at real speaker changes.
"""

from __future__ import annotations

import unittest

from app.services.english import subtitles


def _cues(*rows: tuple[int, int, str]) -> list[subtitles.Segment]:
    return [
        subtitles.Segment(index=i, start=start, end=end, text=text)
        for i, (start, end, text) in enumerate(rows)
    ]


def _labels(segments: list[subtitles.Segment]) -> list[str | None]:
    return [seg.speaker for seg in segments]


class SpeakerParityTests(unittest.TestCase):
    def test_dangling_marker_does_not_flip_the_parity(self):
        """The real cue sequence from a downloaded podcast transcript."""
        cues = _cues(
            (1000, 3000, "could move."),
            (3000, 3010, "could move. >>"),
            (3010, 5000, ">> [laughter]"),
            (5000, 5010, ">> [laughter]"),
            (5010, 7000, ">> [laughter] >> Did you both stand there and wait for somebody"),
            (7000, 9000, "Did you both stand there and wait for somebody?"),
            (9000, 11000, "No, we just stood there quietly."),
        )
        labels = _labels(subtitles.normalize(cues))
        # Opening line is the first speaker, and after exactly ONE real speaker
        # change the rest must stay on the second speaker: a dangling `>>` that
        # counted as a turn used to flip every later label back to A.
        self.assertEqual(labels[0], "A", labels)
        self.assertTrue(all(label == "B" for label in labels[1:]), labels)

    def test_leading_markers_only_count_once(self):
        """Two markers with no words between them are one speaker change."""
        cues = _cues(
            (1000, 3000, "First speaker line."),
            (3000, 3010, "First speaker line. >>"),
            (3010, 5000, ">> Second speaker line."),
            (5000, 7000, "Third speaker line with no marker."),
        )
        labels = _labels(subtitles.normalize(cues))
        self.assertEqual(labels, ["A", "B", "B"], labels)

    def test_opening_marked_cue_is_labelled(self):
        cues = _cues(
            (1000, 3000, "Hello everyone and welcome back."),
            (3000, 3010, "Hello everyone and welcome back. >>"),
            (3010, 5000, ">> Hello Emily. Hi everyone."),
        )
        labels = _labels(subtitles.normalize(cues))
        self.assertEqual(labels, ["A", "B"], labels)

    def test_file_without_markers_stays_unlabelled(self):
        cues = _cues(
            (1000, 3000, "A monologue with no turn markers."),
            (3000, 6000, "Still the same speaker."),
        )
        segments = subtitles.normalize(cues)
        self.assertIsNotNone(segments)
        self.assertTrue(all(seg.speaker is None for seg in segments), _labels(segments))

    def test_marker_with_text_advances_the_turn(self):
        cues = _cues(
            (1000, 3000, "Speaker one."),
            (3000, 6000, ">> Speaker two."),
            (6000, 9000, ">> Speaker three."),
        )
        self.assertEqual(_labels(subtitles.normalize(cues)), ["A", "B", "A"])


if __name__ == "__main__":
    unittest.main()
