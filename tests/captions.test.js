import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('spoken caption segments are clipped and shifted to the output timeline', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'chronicai-caption-test-'));
  try {
    const script = [
      'import json, sys',
      'from python_engine.pipeline import write_clip_srt, ass_color',
      "segments = [{'start': 2.5, 'end': 5.0, 'text': 'spoken words'}, {'start': 8.0, 'end': 9.0, 'text': 'outside clip'}]",
      'path = sys.argv[1]',
      'write_clip_srt(segments, 3.0, 4.0, path)',
      "print(json.dumps({'srt': open(path, encoding='utf-8').read(), 'color': ass_color('#12ABCF')}))"
    ].join('; ');
    const output = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script, path.join(tempDir, 'clip.srt')], {
      cwd: process.cwd(),
      encoding: 'utf8'
    });
    const result = JSON.parse(output);
    assert.match(result.srt, /00:00:00,000 --> 00:00:02,000/);
    assert.match(result.srt, /spoken words/);
    assert.doesNotMatch(result.srt, /outside clip/);
    assert.equal(result.color, '&H00CFAB12');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('caption wrapping keeps words intact and limits each line to the safe width', () => {
  const script = [
    'import json',
    'from python_engine.pipeline import wrap_caption_text',
    "text = 'This caption needs natural wrapping without losing any words.'",
    'lines = wrap_caption_text(text).splitlines()',
    'print(json.dumps({"lines": lines, "joined": " ".join(lines)}))'
  ].join('; ');
  const output = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  const result = JSON.parse(output);
  assert.equal(result.joined, 'This caption needs natural wrapping without losing any words.');
  assert(result.lines.every(line => line.length <= 32));
});

test('clip titles use transcript phrases when AI returns a generic title', () => {
  const script = [
    'from python_engine.pipeline import clean_clip_title, fallback_clip_title',
    "transcript = 'A tiny change can make your videos look much more professional. Here is how.'",
    'fallback = fallback_clip_title(transcript, 2)',
    "print(clean_clip_title('AI Clip', fallback))"
  ].join('; ');
  const title = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  }).trim();
  assert.equal(title, 'A tiny change can make your videos look much more professional');
  assert.doesNotMatch(title, /AI Clip|AI Short/i);
});

test('clip descriptions fall back to transcript sentences when AI metadata is unavailable', () => {
  const script = [
    'from python_engine.pipeline import fallback_clip_description',
    "print(fallback_clip_description('First useful point. Second useful point? Third one! Fourth is beyond the summary.'))"
  ].join('; ');
  const description = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  }).trim();
  assert.equal(description, 'First useful point. Second useful point? Third one!');
});

test('rendering retains an SRT sidecar for YouTube captions when video captions are enabled', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'chronicai-caption-render-test-'));
  try {
    const outputPath = path.join(tempDir, 'clip.mp4');
    const script = [
      'from pathlib import Path',
      'from unittest.mock import patch',
      'from python_engine.pipeline import make_clip',
      "def render(command, **kwargs): Path(command[-1]).write_bytes(b'video')",
      "segments = [{'start': 0.0, 'end': 2.0, 'text': 'spoken caption'}]",
      "with patch('python_engine.pipeline.subprocess.run', side_effect=render):",
      `    make_clip('source.mp4', ${JSON.stringify(outputPath)}, 0, 3, {'captionsEnabled': False, 'youtubeCaptionsEnabled': True}, segments)`,
      `print(Path(${JSON.stringify(outputPath)}).with_suffix('.srt').read_text(encoding='utf-8'))`
    ].join('\n');
    const srt = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
      cwd: process.cwd(),
      encoding: 'utf8'
    });
    assert.match(srt, /spoken caption/);
    assert.match(srt, /00:00:00,000 --> 00:00:02,000/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('generated shorts use 15-second clip lengths', () => {
  const script = [
    'import json',
    'from python_engine.pipeline import SHORT_LENGTH_SECONDS, build_clip_starts',
    "print(json.dumps({'length': SHORT_LENGTH_SECONDS, 'starts45': build_clip_starts(45), 'starts20': build_clip_starts(20)}))"
  ].join('\n');
  const output = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  const result = JSON.parse(output);
  assert.equal(result.length, 15);
  assert.deepEqual(result.starts45, [0, 15, 30]);
  assert.deepEqual(result.starts20, [0]);
});

test('Groq metadata generation parses OpenAI-compatible responses', () => {
  const script = [
    'import json',
    'from unittest.mock import patch',
    'from python_engine.pipeline import groq_captions',
    "class Response:",
    "    def __enter__(self): return self",
    "    def __exit__(self, *args): return False",
    "    def read(self): return json.dumps({'choices': [{'message': {'content': '{\"title\":\"Useful Short\",\"description\":\"Description\",\"caption\":\"Caption\",\"hashtags\":[\"#shorts\"]}'}}]}).encode()",
    "with patch('python_engine.pipeline.urllib.request.urlopen', return_value=Response()):",
    "    result = groq_captions('A useful transcript', 'test-key', 'llama-3.3-70b-versatile')",
    "print(json.dumps(result))"
  ].join('\n');
  const output = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  const result = JSON.parse(output);
  assert.equal(result.title, 'Useful Short');
  assert.equal(result.description, 'Description');
  assert.deepEqual(result.hashtags, ['#shorts']);
});

test('missing FFmpeg whisper filter skips captions without failing video processing', () => {
  const script = [
    'import contextlib, io, json',
    'from types import SimpleNamespace',
    'from unittest.mock import patch',
    'from python_engine.pipeline import transcribe_with_whisper',
    "calls = iter([SimpleNamespace(stdout='0'), SimpleNamespace(stdout='filters without speech support')])",
    "warning = io.StringIO()",
    "with patch('python_engine.pipeline.subprocess.run', side_effect=lambda *args, **kwargs: next(calls)), contextlib.redirect_stderr(warning):",
    "    result = transcribe_with_whisper('video.mp4', '.', 'job', 'models', 'base')",
    "print(json.dumps({'segments': result, 'warning': warning.getvalue()}))"
  ].join('\n');
  const output = execFileSync(process.env.PYTHON_EXECUTABLE || 'python', ['-c', script], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  const result = JSON.parse(output);
  assert.deepEqual(result.segments, []);
  assert.match(result.warning, /Speech captions were skipped/);
});
