"""
브라우저 자동 테스트: 카메라 수어 인식(역방향) 전체 흐름.
카메라 대신 외부 데이터 원본 문장 영상을 넣는다(개발 모드 ?camtest=). 영상은 ZIP(없으면 꺼내 둔 정면 영상)에서 메모리로만 읽어 브라우저에 넘기고 파일로 저장하지 않는다.
견본(public/signs/ksl/templates.json)에 쓰인 촬영본은 시험에서 뺀다(정답을 미리 본 시험이 되지 않도록).

준비: pip install playwright && python -m playwright install chromium, 개발 서버(포트 3001)
실행: python tests/e2e_camera.py [최대 시험 수] [SEN0358,SEN0788 처럼 문장 번호만 고르기]
"""
import asyncio, json, re, sys
from urllib.parse import urlparse
from pathlib import Path
from playwright.async_api import async_playwright

sys.stdout.reconfigure(encoding='utf-8')
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import extsrc_extracts as ax  # 원본 압축이 없으면 뽑아 둔 추출물에서 읽는다
DATA = ROOT / 'extsrc_data' / '수어 영상' / '1.Training'
VIDEO = {'REAL02': DATA / '[원천]03_real_sen_video.zip', 'REAL01': DATA / '[원천]02_real_sen_video.zip'}
MORPH = DATA / '[라벨]01_real_sen_morpheme.zip'
TPL = json.loads((ROOT / 'public/signs/ksl/templates.json').read_text(encoding='utf-8'))
VOCAB = json.loads((ROOT / 'public/signs/ksl/vocabulary.json').read_text(encoding='utf-8'))
KOREAN = {v['gloss']: v['korean'] for v in VOCAB['entries'] if v['verified']}
USED = {t['take'] for ts in TPL['words'].values() for t in ts}
ONLY = set(sys.argv[2].split(',')) if len(sys.argv) > 2 else set()


# 창문을 '내리다'(유리 내리다 문장들)는 하차 '내리다'와 다른 수어라 시험에서 뺀다(원본 좌표 비교로 확인한 두 무리)
OTHER_SENSE = {f'SEN{n:04d}' for n in list(range(496, 545))}


def pick_cases(limit):
    """견본에 안 쓴 촬영본 중, 모든 단어가 검증된 말인 문장. 정답 글 = 단어별 한국어를 이은 것(문장 견본이 있으면 그것)"""
    z = ax.open_archive(MORPH); cases = []
    vids = {a: {re.search(r'(NIA_SL_SEN\d+_' + a + r'_F)\.mp4', n).group(1): n for n in ax.open_archive(p).namelist() if re.search(r'SEN\d+_' + a + r'_F\.mp4', n)} for a, p in VIDEO.items()}
    per_actor = {'REAL01': 0, 'REAL02': 0}
    for n in sorted(z.namelist()):
        m = re.search(r'(NIA_SL_(SEN\d+)_(REAL0[12])_F)_morpheme', n)
        if not m or m.group(1) in USED or m.group(1) not in vids[m.group(3)] or m.group(2) in OTHER_SENSE:
            continue
        if ONLY and m.group(2) not in ONLY:
            continue
        gl = [s['attributes'][0]['name'] for s in json.loads(z.read(n))['data']]
        phrase = ' '.join(gl)
        if phrase in KOREAN:
            expect = KOREAN[phrase]
        elif all(g in KOREAN for g in gl):
            expect = ' '.join(KOREAN[g] for g in gl)
        else:
            continue
        if per_actor[m.group(3)] >= (limit + 1) // 2:
            continue
        per_actor[m.group(3)] += 1
        cases.append((m.group(1), m.group(3), phrase, expect))
        if len(cases) >= limit:
            break
    return cases, vids


async def main(limit):
    cases, vids = pick_cases(limit)
    print(f'시험 {len(cases)}건 (견본에 안 쓴 촬영본)')
    ok = 0
    async with async_playwright() as p:
        br = await p.chromium.launch(args=['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'])
        for take, actor, phrase, expect in cases:
            data = ax.open_archive(VIDEO[actor]).read(vids[actor][take])
            pg = await br.new_page()
            logs = []
            pg.on('console', lambda m: logs.append(f'{m.type}: {m.text[:160]}'))
            # 경로가 정확히 /camtest.mp4인 요청만 가로챈다(페이지 주소의 ?camtest=/camtest.mp4까지 잡으면 페이지 대신 영상이 내려감)
            await pg.route(lambda u: urlparse(u).path == '/camtest.mp4', lambda r: r.fulfill(status=200, body=data, headers={'Content-Type': 'video/mp4'}))
            await pg.goto('http://localhost:3001/?debug=1&camtest=/camtest.mp4')
            await pg.wait_for_selector('.camsign-open', timeout=90000)
            await pg.wait_for_timeout(1500)
            if await pg.locator('.lang-option:not([disabled])').count():   # 처음 방문: 나라 선택 화면에서 한국수어
                await pg.click('.lang-option:not([disabled])')
            await pg.click('.camsign-open')
            await pg.click('text=카메라 켜기')
            try:
                await pg.wait_for_selector('.camsign-last', timeout=600000)  # GPU 없는 자동 브라우저는 프레임당 약 1.2초
                await pg.wait_for_timeout(1500)
                text = await pg.inner_text('.camsign-text')
                last = await pg.inner_text('.camsign-last')
            except Exception as e:
                msg = await pg.locator('.camsign-msg').all_inner_texts()
                text, last = '', f'시간 초과 · 화면 안내: {msg}'
            hit = text.strip() == expect
            ok += hit
            print(('PASS ' if hit else 'FAIL ') + f'{take} [{phrase}] 정답 "{expect}" → 화면 "{text}" ({last})', flush=True)
            if not hit:
                print('   콘솔:', [l for l in logs if l.startswith(('error', 'warning'))][:4])
            await pg.close()
        await br.close()
    print(f'결과: {ok}/{len(cases)}')


if __name__ == '__main__':
    asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 6))
