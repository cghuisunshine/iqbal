#!/usr/bin/env python3
"""Resumable Groq transcription; credentials are read only into memory."""
import json
import math
import re
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / '.groq_transcription'
MODEL = 'whisper-large-v3'
ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions'


def log(message):
    print(time.strftime('%H:%M:%S'), message, flush=True)


def run(args):
    return subprocess.run(args, check=True, capture_output=True, text=True)


def read_key():
    for line in Path('/Users/chenguagnghui/audio/.env').read_text().splitlines():
        m = re.match(r'\s*(?:export\s+)?GROQ_API_KEY\s*=\s*(.*)', line)
        if m:
            value = m[1].strip()
            if value.startswith(('"', "'")):
                value = value[1:value.index(value[0], 1)]
            else:
                value = value.split(' #', 1)[0].strip()
            if value:
                return value
    raise RuntimeError('No GROQ_API_KEY found in the specified .env file')


def atomic_json(path, data):
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n')
    temporary.replace(path)


def transcribe(path, key, prompt=''):
    boundary = '----GroqTranscribe' + uuid.uuid4().hex
    body = bytearray()
    fields = {'model': MODEL, 'response_format': 'verbose_json',
              'temperature': '0', 'timestamp_granularities[]': 'segment'}
    if prompt:
        fields['prompt'] = prompt
    for name, value in fields.items():
        body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    body.extend(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.flac"\r\nContent-Type: audio/flac\r\n\r\n'.encode())
    body.extend(path.read_bytes())
    body.extend(f'\r\n--{boundary}--\r\n'.encode())
    request = urllib.request.Request(ENDPOINT, data=body, headers={
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'User-Agent': 'Iqbal-Groq-Transcriber/1.0'})
    for attempt in range(8):
        try:
            with urllib.request.urlopen(request, timeout=360) as response:
                result = json.load(response)
            if not result.get('text', '').strip() or not result.get('segments'):
                raise RuntimeError('Groq returned an empty transcript or no segments')
            return result
        except urllib.error.HTTPError as error:
            detail = error.read().decode(errors='replace').replace(key, '[REDACTED]')
            if error.code not in (429, 500, 502, 503, 504) or attempt == 7:
                raise RuntimeError(f'Groq HTTP {error.code}: {detail[:800]}') from None
            retry = error.headers.get('retry-after', '')
            try:
                delay = float(retry)
            except ValueError:
                match = re.search(r'try again in ([\d.]+)s', detail)
                delay = float(match[1]) if match else min(60, 5 * 2 ** attempt)
            log(f'Groq HTTP {error.code}; retrying in {math.ceil(delay)} seconds')
            time.sleep(max(1, delay))
        except urllib.error.URLError as error:
            # Exit promptly on restricted-network errors so the caller can request access.
            raise RuntimeError('Groq network error: ' + str(error.reason).replace(key, '[REDACTED]')) from None


def timestamp(seconds):
    ms = max(0, round(seconds * 1000))
    hours, ms = divmod(ms, 3600000)
    minutes, ms = divmod(ms, 60000)
    seconds, ms = divmod(ms, 1000)
    return f'{hours:02}:{minutes:02}:{seconds:02},{ms:03}'


def process(source, key):
    directory = CACHE / source.stem
    directory.mkdir(exist_ok=True)
    manifest_path = directory / 'manifest.json'
    stat = source.stat()
    identity = {'size': stat.st_size, 'mtime_ns': stat.st_mtime_ns, 'model': MODEL}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text())
        if manifest['identity'] != identity:
            raise RuntimeError(f'{source.name} changed since the cached transcription')
    else:
        duration = float(json.loads(run(['ffprobe', '-v', 'error', '-show_entries',
            'format=duration', '-of', 'json', str(source)]).stdout)['format']['duration'])
        log(f'{source.name}: finding pauses in {duration / 60:.1f} minutes of audio')
        detection = run(['ffmpeg', '-hide_banner', '-nostdin', '-i', str(source),
            '-af', 'silencedetect=noise=-32dB:d=0.4', '-f', 'null', '-']).stderr
        pauses = []
        silence_start = None
        for line in detection.splitlines():
            start = re.search(r'silence_start: ([\d.]+)', line)
            end = re.search(r'silence_end: ([\d.]+)', line)
            if start:
                silence_start = float(start[1])
            if end and silence_start is not None:
                pauses.append((silence_start + float(end[1])) / 2)
                silence_start = None
        bounds = [0.0]
        while duration - bounds[-1] > 930:
            target = bounds[-1] + 900
            choices = [p for p in pauses if target - 30 <= p <= target + 30]
            bounds.append(min(choices, key=lambda p: abs(p - target)) if choices else target)
        bounds.append(duration)
        manifest = {'identity': identity, 'source': source.name, 'duration': duration,
                    'boundaries': bounds}
        atomic_json(manifest_path, manifest)
    bounds = manifest['boundaries']
    segments, paragraphs, chunks = [], [], []
    for index, (start, end) in enumerate(zip(bounds, bounds[1:])):
        chunk = directory / f'{index + 1:03}.flac'
        response_path = directory / f'{index + 1:03}.json'
        if response_path.exists():
            result = json.loads(response_path.read_text())
            log(f'{source.name}: using cached chunk {index + 1}/{len(bounds)-1}')
        else:
            if not chunk.exists() or chunk.stat().st_size >= 25_000_000:
                run(['ffmpeg', '-v', 'error', '-nostdin', '-y', '-ss', str(start),
                     '-i', str(source), '-t', str(end-start), '-map', '0:a:0',
                     '-ar', '16000', '-ac', '1', '-sample_fmt', 's16',
                     '-c:a', 'flac', str(chunk)])
            if chunk.stat().st_size >= 25_000_000:
                raise RuntimeError(f'Chunk exceeds upload limit: {chunk.name}')
            log(f'{source.name}: transcribing chunk {index + 1}/{len(bounds)-1} '
                f'({start / 60:.1f}–{end / 60:.1f} min)')
            prompt = ' '.join(paragraphs[-1].split()[-120:]) if paragraphs else ''
            result = transcribe(chunk, key, prompt)
            atomic_json(response_path, result)
        paragraphs.append(result['text'].strip())
        chunks.append({'start': start, 'end': end, 'language': result.get('language'),
                       'response': str(response_path.relative_to(ROOT))})
        for entry in result['segments']:
            entry = dict(entry)
            entry['id'] = len(segments)
            entry['start'] = max(start, min(end, start + float(entry['start'])))
            entry['end'] = max(entry['start'], min(end, start + float(entry['end'])))
            entry['chunk'] = index + 1
            segments.append(entry)
    text = '\n\n'.join(paragraphs) + '\n'
    source.with_suffix('.txt').write_text(text)
    subtitle = []
    for entry in segments:
        if entry['end'] > entry['start'] and entry['text'].strip():
            subtitle.append(f"{len(subtitle)+1}\n{timestamp(entry['start'])} --> {timestamp(entry['end'])}\n{entry['text'].strip()}\n")
    source.with_suffix('.srt').write_text('\n'.join(subtitle))
    atomic_json(source.with_suffix('.json'), {'source': source.name, 'provider': 'Groq',
        'model': MODEL, 'duration': manifest['duration'], 'text': text,
        'chunks': chunks, 'segments': segments})
    log(f'{source.name}: saved TXT, SRT, JSON; {len(text.split())} words, {len(subtitle)} segments')


def main():
    key = read_key()
    files = sorted(p for p in ROOT.iterdir() if p.suffix.lower() == '.mp3')
    for source in files:
        process(source, key)
    log(f'Finished all {len(files)} MP3 files')


if __name__ == '__main__':
    main()
