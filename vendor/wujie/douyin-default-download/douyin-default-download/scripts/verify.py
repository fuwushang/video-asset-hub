"""Rehash a local download and decode every video frame using PyAV."""
import argparse
import hashlib
import json
from pathlib import Path


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('file', type=Path)
    parser.add_argument('--download-report', type=Path)
    parser.add_argument('--reference', type=Path)
    args = parser.parse_args()
    path = args.file.expanduser().resolve()
    result = {'file': str(path), 'bytes': path.stat().st_size,
              'sha256': sha256(path), 'video_decode_completed': False}
    valid = True
    if args.download_report:
        expected = json.loads(args.download_report.read_text(encoding='utf-8'))
        result['download_report_matches'] = bool(
            expected.get('complete') and expected.get('bytes') == result['bytes']
            and expected.get('sha256') == result['sha256'])
        valid = result['download_report_matches']
    if args.reference:
        reference = args.reference.expanduser().resolve()
        result['reference_same_size_and_sha256'] = (
            reference.stat().st_size == result['bytes']
            and sha256(reference) == result['sha256'])
    try:
        import av
        with av.open(str(path)) as container:
            video = container.streams.video[0]
            result.update(width=video.width, height=video.height,
                          codec=video.codec_context.name,
                          fps=str(video.average_rate), declared_frames=video.frames,
                          duration_seconds=container.duration / av.time_base
                          if container.duration is not None else None)
            count = 0
            corrupt = 0
            for frame in container.decode(video):
                count += 1
                corrupt += int(frame.is_corrupt)
            result.update(decoded_video_frames=count, corrupt_frames=corrupt,
                          video_decode_completed=count > 0 and corrupt == 0)
            if video.frames:
                result['declared_frame_count_matches'] = count == video.frames
                valid = valid and result['declared_frame_count_matches']
            valid = valid and result['video_decode_completed']
    except ImportError:
        result['decode_error'] = 'PyAV missing; install av in the selected Python environment'
        valid = False
    except Exception as exc:
        result['decode_error'] = type(exc).__name__
        valid = False
    result['verification_passed'] = bool(valid)
    path.with_suffix(path.suffix + '.verification.json').write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if valid else 1


if __name__ == '__main__':
    raise SystemExit(main())
