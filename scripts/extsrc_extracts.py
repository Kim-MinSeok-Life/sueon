#!/usr/bin/env python3
"""원본 압축 대신, 뽑아 둔 추출물을 압축 파일처럼 읽는다(읽기 전용).

원본 압축(영상·형태소 라벨)을 읽던 스크립트가 압축이 없어도 돌도록, zipfile.ZipFile과 같은
namelist()·read(name)을 가진 객체를 돌려준다. 압축 파일이 있으면 그대로 압축을 연다.

  형태소 라벨: scripts/extract_extsrc_archive.py segments 결과(<압축 이름>.jsonl, 한 줄 = 원본 JSON 하나)
              폴더 위치는 환경 변수 SUEON_SEGMENTS
  정면 영상:   원본 그대로 꺼내 둔 mp4(<폴더>/<압축 이름>/<촬영 이름>.mp4)
              폴더 위치는 환경 변수 SUEON_FRONT_VIDEOS (없으면 extsrc_data/정면영상)

정면이 아닌 카메라의 영상은 원본 크기로 남기지 않았으므로(줄인 영상과 견본만 있음) 여기서 다루지 않는다.
SUEON_USE_EXTRACTS=1 이면 압축 파일이 있어도 추출물을 쓴다(둘의 결과를 비교할 때).
"""
from __future__ import annotations

import json
import os
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _force() -> bool:
    return os.environ.get('SUEON_USE_EXTRACTS') == '1'


def segments_file(zip_path) -> Path | None:
    d = os.environ.get('SUEON_SEGMENTS')
    if not d:
        return None
    p = Path(d) / (Path(zip_path).stem + '.jsonl')
    return p if p.is_file() else None


def video_folder(zip_path) -> Path | None:
    d = Path(os.environ.get('SUEON_FRONT_VIDEOS') or ROOT / 'extsrc_data' / '정면영상')
    p = d / Path(zip_path).stem
    return p if p.is_dir() else None


class LabelArchive:
    """<압축 이름>.jsonl → 원본 압축과 같은 항목 이름·같은 내용(JSON으로 읽으면 같음)"""

    def __init__(self, jsonl: Path):
        self.path = Path(jsonl)
        self._line: dict[str, str] = {}
        with open(self.path, encoding='utf-8') as f:
            for line in f:
                # 항목 이름만 먼저 꺼낸다(줄 전체를 풀지 않음): {"take": ..., "entry": "<이름>", "json": ...}
                i = line.find('"entry": "')
                if i < 0:
                    continue
                j = line.index('"', i + 10)
                self._line[json.loads(line[i + 9:j + 1])] = line

    def namelist(self) -> list[str]:
        return list(self._line)

    def read_json(self, name: str):
        return json.loads(self._line[name])['json']

    def read(self, name: str) -> bytes:
        return json.dumps(self.read_json(name), ensure_ascii=False).encode('utf-8')


class VideoFolder:
    """꺼내 둔 정면 영상 폴더 → 항목 이름은 파일 이름(<촬영 이름>.mp4)"""

    def __init__(self, folder: Path):
        self.path = Path(folder)

    def namelist(self) -> list[str]:
        return sorted(n for n in os.listdir(self.path) if n.endswith('.mp4'))

    def file(self, name: str) -> Path:
        return self.path / name.replace('\\', '/').rsplit('/', 1)[-1]

    def read(self, name: str) -> bytes:
        return self.file(name).read_bytes()


def exists(zip_path) -> bool:
    """압축 파일이 있거나, 대신 읽을 추출물이 있는가"""
    return os.path.exists(zip_path) or segments_file(zip_path) is not None or video_folder(zip_path) is not None


def open_archive(zip_path):
    """압축 파일이 있으면 압축을, 없으면 추출물을 연다"""
    if os.path.exists(zip_path) and not _force():
        return zipfile.ZipFile(zip_path)
    seg = segments_file(zip_path)
    if seg is not None:
        return LabelArchive(seg)
    vid = video_folder(zip_path)
    if vid is not None:
        return VideoFolder(vid)
    if os.path.exists(zip_path):
        return zipfile.ZipFile(zip_path)
    raise FileNotFoundError(f'압축 파일도 추출물도 없습니다: {zip_path} (SUEON_SEGMENTS·SUEON_FRONT_VIDEOS 확인)')
