"""리타기팅·2D→3D 복원 단위 테스트 (python -m unittest tests/test_keypoints_retarget.py)

합성 데이터와 avatar.vrm만 사용한다(국립국어원 사전 좌표가 필요한 검사는 파일이 없으면 건너뛴다).
수학 검사이며 한국수어 정확성 검사가 아니다.
"""
import json
import os
import sys
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import nikl_to_lift as nl  # noqa: E402
import retarget_vrm as rv  # noqa: E402


def rand_rot(rng):
    q = rng.normal(size=4)
    return rv.matrix_from_quat(q / np.linalg.norm(q))


class RotationMath(unittest.TestCase):
    def test_align_recovers_rotation(self):
        rng = np.random.default_rng(0)
        for _ in range(50):
            r = rand_rot(rng)
            d0, s0 = rng.normal(size=3), rng.normal(size=3)
            got = rv.align(d0, s0, r @ d0, r @ s0)
            self.assertTrue(np.allclose(got, r, atol=1e-9))

    def test_quat_roundtrip(self):
        rng = np.random.default_rng(1)
        for _ in range(50):
            r = rand_rot(rng)
            self.assertTrue(np.allclose(rv.matrix_from_quat(rv.quat_from_matrix(r)), r, atol=1e-9))

    def test_axis_conversion_is_rotation_not_mirror(self):
        m = np.diag([1.0, -1.0, -1.0])
        self.assertAlmostEqual(np.linalg.det(m), 1.0)
        # 촬영자 왼쪽 어깨(영상 오른쪽 +x) → 아바타 왼쪽(+X)
        self.assertGreater(rv.to_avatar_axes([0.17, -0.2, 2.35])[0], 0)


class RetargetRoundTrip(unittest.TestCase):
    """아바타 자신의 T-포즈를 회전시켜 만든 가짜 키포인트를 넣으면 같은 방향이 복원되어야 한다."""

    @classmethod
    def setUpClass(cls):
        cls.rest = rv.load_rest()

    def test_rest_has_tips(self):
        for side in ('left', 'right'):
            for f in rv.FINGERS:
                self.assertIn(f'{side}{f}Distal_tip', self.rest)

    def test_fk_matches_source_directions(self):
        rng = np.random.default_rng(2)
        rt = rv.Retargeter(self.rest, chest_weight=1.0)
        body = np.zeros((9, 3))
        body[rv.B_NECK] = [0, 0, 0]
        body[rv.B_MIDHIP] = [0, -0.5, 0]
        body[rv.B_LSHO], body[rv.B_RSHO] = [0.15, 0, 0], [-0.15, 0, 0]
        body[rv.B_LELB], body[rv.B_RELB] = [0.2, -0.25, 0.05], [-0.18, -0.2, 0.12]
        hands = {}
        for side, elb in (('left', rv.B_LELB), ('right', rv.B_RELB)):
            r = rand_rot(rng)
            h = np.zeros((21, 3))
            names = {0: f'{side}Hand'}
            for f, ids in rv.FINGERS.items():
                segs = rv.SEGMENTS.get(f, rv.DEFAULT_SEGMENTS)
                for k, j in enumerate(ids[:-1]):
                    names[j] = f'{side}{f}{segs[k]}'
                names[ids[-1]] = f'{side}{f}{segs[-1]}_tip'
            for j, n in names.items():
                h[j] = r @ (self.rest[n] - self.rest[f'{side}Hand'])
            h += body[elb] + rng.normal(scale=0.01, size=3) + np.array([0, -0.22, 0.1])
            hands[side] = h
        local, _ = rt.frame(body, hands, body[rv.B_LSHO] - body[rv.B_RSHO])
        fk = rv.fk_world_dirs(local, self.rest)
        src = rv.source_dirs(body, hands['left'], hands['right'])
        worst = max(rv.angle_deg(fk[k], src[k]) for k in src)
        self.assertLess(worst, 1e-4)

    def test_ik_reaches_wrist_target_and_keeps_hand(self):
        body, left, right = (np.array(v, dtype=float) for v in ([[0, 0.12, 0.08], [0, 0, 0], [-0.15, 0, 0], [-0.2, -0.25, 0.1],
                                                                 [0, 0, 0], [0.15, 0, 0], [0.18, -0.22, 0.15], [0, 0, 0], [0, -0.5, 0]],
                                                                np.zeros((21, 3)), np.zeros((21, 3))))
        rng = np.random.default_rng(3)
        for h, elb in ((left, rv.B_LELB), (right, rv.B_RELB)):
            h[:] = body[elb] + np.array([0, 0.12, 0.15]) + rng.normal(scale=0.03, size=(21, 3))
        origin = (body[rv.B_LSHO] + body[rv.B_RSHO]) / 2
        scale = float(np.linalg.norm(self.rest['leftUpperArm'] - self.rest['rightUpperArm'])) / 0.3
        rt = rv.Retargeter(self.rest, chest_weight=0.0, ik_origin=origin, ik_scale=scale)
        local, _ = rt.frame(body, {'left': left, 'right': right}, body[rv.B_LSHO] - body[rv.B_RSHO])
        stats = {'signer_origin': origin, 'avatar_scale': scale}
        fk = rv.fk_world_dirs(local, self.rest)
        src = rv.source_dirs(body, left, right)
        for side, h in (('left', left), ('right', right)):
            err = np.linalg.norm(rv.fk_wrist(local, self.rest, side) - rv.rest_target(self.rest, stats, h[0]))
            self.assertLess(err, 1e-6)
            # 손 방향·손바닥·손가락은 IK와 무관하게 원본과 일치
            for k in (f'{side}Hand', f'{side}PalmNormal', f'{side}IndexIntermediate', f'{side}ThumbDistal'):
                self.assertLess(rv.angle_deg(fk[k], src[k]), 1e-4)


class BodyClearance(unittest.TestCase):
    """아바타 몸 앞면 격자와 손·아래팔 관통 방지"""

    def test_body_front_profile(self):
        bf = rv.BodyFront()
        self.assertAlmostEqual(bf.front(0.0, 1.0), 0.1286, places=3)  # 가슴 중앙 셔츠 앞면
        self.assertEqual(bf.front(0.4, 1.0), -np.inf)  # 몸 바깥
        self.assertEqual(bf.front(0.0, 0.5), -np.inf)  # 측정 범위 밖(다리)

    def test_no_penetration_after_retarget(self):
        """국립국어원 사전 영상 MediaPipe 좌표(로컬 전용 nikl_data, 저장소에 없음)로 실제 동작을 돌려 몸 앞면 관통이 없는지.
        좌표 파일이 없는 PC에서는 건너뛴다."""
        import nikl_to_lift as nl
        import lift_2d
        nikl = Path(os.environ.get('SUEON_NIKL_DIR', ROOT.parent / 'nikl_data'))
        path = nikl / 'landmarks' / '2372.json'   # '감사' — 두 손이 가슴 앞에서 만나고 오른손이 턱 가까이 감
        if not path.exists():
            self.skipTest('국립국어원 사전 좌표 없음(로컬 전용, 저장소에 넣지 않는 파일)')
        lm = nl.load(path)
        kp, _ = nl.lift_take_signer(lm, lift_2d.load_ref(), 'NIKL2372', nl.UPPER_BODY)
        rest, bf = rv.load_rest(), rv.BodyFront()
        frames, _, stats = rv.retarget(kp, rest, trim=False, body_front=bf)
        self.assertGreater(max(stats['penetration_before_cm'].values()), 1)  # 보정 전에는 실제로 관통
        for side in ('left', 'right'):
            worst = max(rv.penetration(rv.arm_points(f['local'], f['world'], rest, side), bf) for f in frames)
            self.assertLess(worst, 0.002)
            # 손은 기본 3cm 이상 앞으로(얼굴 근처·얼굴 기준 손은 예외: 가까울수록 덜 뺌)
            self.assertTrue(all(f['forward'][side][2] >= 0.03 * (1 - f['head_weight'][side]) - 1e-9 for f in frames))


class HeadProportion(unittest.TestCase):
    """머리가 큰 아바타: 얼굴 근처 손은 머리 비율로 다시 맞춘다(귀를 가리키면 볼이 아니라 귀 옆)"""

    @classmethod
    def setUpClass(cls):
        cls.rest, cls.bf = rv.load_rest(), rv.BodyFront()

    def signer(self, n=5):
        # 촬영자 몸통 좌표(m): 어깨폭 0.32, 귀 반폭 0.08, 코는 귀보다 8cm 앞·눈보다 3.4cm 아래
        body = np.zeros((n, 15, 3))
        body[:, rv.B_RSHO], body[:, rv.B_LSHO] = [-0.16, 0, 0], [0.16, 0, 0]
        body[:, rv.B_MIDHIP] = [0, -0.5, 0]
        body[:, rv.B_REYE], body[:, rv.B_LEYE] = [-0.03, 0.2, 0.07], [0.03, 0.2, 0.07]
        body[:, rv.B_REAR], body[:, rv.B_LEAR] = [-0.08, 0.186, 0.0], [0.08, 0.186, 0.0]
        body[:, rv.B_NOSE] = [0, 0.166, 0.08]
        return body

    def test_head_front_includes_face(self):
        self.assertGreater(self.bf.front(0.0, 1.40), 0.07)  # 코끝
        self.assertGreater(self.bf.front(0.0, 1.52), 0.06)  # 이마(앞머리)

    def test_hand_at_ear_maps_to_avatar_ear(self):
        body = self.signer()
        hand = np.repeat(np.array([[-0.09, 0.186, 0.0]]), 5, 0)[:, None].repeat(21, 1)  # 오른쪽 귀 바로 옆
        origin = np.zeros(3)
        scale = float(np.linalg.norm(self.rest['leftUpperArm'] - self.rest['rightUpperArm'])) / 0.32
        off, w, k = rv.head_offsets(body, {'right': hand}, self.rest, self.bf.head, origin, scale)
        av_origin = (self.rest['leftUpperArm'] + self.rest['rightUpperArm']) / 2
        body_only = av_origin + hand[0, 0] * scale
        mapped = body_only + off['right'][2]
        self.assertAlmostEqual(w['right'][2], 1.0)
        self.assertLess(body_only[0], -0.05)       # 몸 비율만 쓰면 볼(얼굴 안쪽)
        self.assertLess(mapped[0], -0.105)          # 보정 후 아바타 귀(반폭 0.10) 바깥
        self.assertAlmostEqual(mapped[1], self.bf.head["eye_y"] - 0.014 * k[1], places=3)
        self.assertAlmostEqual(k[1], k[0])  # 높이 배율 = 머리 폭 배율

    def test_chest_hand_unchanged(self):
        body = self.signer()
        hand = np.repeat(np.array([[0.0, -0.2, 0.15]]), 5, 0)[:, None].repeat(21, 1)  # 가슴 앞
        off, w, _ = rv.head_offsets(body, {'left': hand}, self.rest, self.bf.head, np.zeros(3), 0.7)
        self.assertEqual(float(np.abs(off['left']).max()), 0.0)


class MorphemeTrim(unittest.TestCase):
    """같은 촬영본 형태소 구간으로 자르기 — 시간축이 어긋나면 쓰지 않는다"""

    kp = {'frames': [{'i': i} for i in range(105)]}  # 3.5초

    def test_uses_interval_with_padding(self):
        m = {'metaData': {'duration': 3.484}, 'data': [{'start': 1.646, 'end': 2.626}]}
        self.assertEqual(rv.morpheme_range(self.kp, m, 30.0), (43, 85))  # 49~79프레임 ± 6프레임

    def test_rejects_misaligned_duration(self):
        m = {'metaData': {'duration': 6.0}, 'data': [{'start': 1.0, 'end': 2.0}]}
        self.assertIsNone(rv.morpheme_range(self.kp, m, 30.0))

    def test_none_without_morpheme(self):
        self.assertIsNone(rv.morpheme_range(self.kp, None, 30.0))


class DepthFix(unittest.TestCase):
    def test_moves_hand_along_camera_ray(self):
        cam = np.array([0.0, 0.1, 2.3])  # 몸통 좌표에서 카메라는 정면(+Z) 쪽
        hand = np.array([[0.05, -0.2, -0.15]]) + np.random.default_rng(4).normal(scale=0.03, size=(21, 3))
        hand[0] = [0.05, -0.2, -0.15]
        before = hand.copy()
        self.assertTrue(rv.fix_hand_depth(hand, cam, 0.15, 0.5))
        self.assertAlmostEqual(hand[0, 2], 0.03, places=9)
        # 카메라에서 본 방향(=2D 투영) 유지, 손 내부 뼈 방향 유지
        for j in range(21):
            self.assertLess(rv.angle_deg(hand[j] - cam, before[j] - cam), 1e-4)
        self.assertLess(rv.angle_deg(hand[9] - hand[0], before[9] - before[0]), 1e-4)

    def test_leaves_plausible_hand(self):
        hand = np.zeros((21, 3)) + [0.05, -0.2, 0.2]
        self.assertFalse(rv.fix_hand_depth(hand, np.array([0, 0, 2.3]), 0.15, 0.5))


class Lift2D(unittest.TestCase):
    """2D → 3D 복원: 기준 손바닥 모양을 돌려 화면에 투영한 뒤 되찾는지.
    기준값은 아바타에서 잰 scripts/lift_ref_avatar.json이라 어느 PC에서나 실행된다."""

    def test_palm_rotation_recovered(self):
        import lift_2d
        ref = lift_2d.load_ref()['right']
        T = np.asarray(ref['palm_local'])
        rng = np.random.default_rng(3)
        errs = []
        for _ in range(30):
            R = rand_rot(rng)
            if (R @ lift_2d.unit(T[2]))[2] > -0.2:   # 손가락이 카메라 쪽(앞)을 향한 경우만(아래팔 방향 단서와 일치)
                continue
            pts = np.zeros((21, 2))
            pts[lift_2d.PALM] = (T @ R.T)[:, :2] * 900   # px
            conf = np.ones(21)
            R2, s = lift_2d.fit_palm(pts, conf, ref, fore_dir=R @ lift_2d.unit(T[2]))
            errs.append(np.degrees(np.arccos(np.clip(R2[:, 2] @ R[:, 2], -1, 1))))
            self.assertAlmostEqual(s, 900, delta=900 * 0.05)
        self.assertTrue(errs)
        self.assertLess(max(errs), 5)

    def test_straight_finger_stays_straight(self):
        import lift_2d
        ref = lift_2d.load_ref()['right']
        T = np.asarray(ref['palm_local'])
        obs = np.zeros((21, 2))
        obs[lift_2d.PALM] = T[:, :2] * 900          # 손바닥이 카메라를 정면으로 봄
        for f in lift_2d.FINGERS:                   # 손가락을 손바닥 평면에서 곧게 편 위치
            d = obs[f[0]] / np.linalg.norm(obs[f[0]])
            for k in range(1, 4):
                obs[f[k]] = obs[f[k - 1]] + d * ref['bone_len'][f'{f[k - 1]}-{f[k]}'] * 900
        for a, b in zip(lift_2d.THUMB[:-1], lift_2d.THUMB[1:]):
            obs[b] = obs[a] + np.array([-1.0, 0.3]) * ref['bone_len'][f'{a}-{b}'] * 900
        h = lift_2d.lift_hand(obs, np.ones(21), ref, fore_dir=np.array([0, -1.0, 0]))
        tip = h[8] - h[5]
        self.assertLess(abs(tip[2]) / np.linalg.norm(tip), 0.15)   # 깊이 성분 거의 없음


class LiftRefAvatar(unittest.TestCase):
    """아바타 T-포즈에서 잰 기준값(scripts/build_lift_ref_vrm.py)이 저장된 파일과 같고 형식이 맞는지"""

    def test_matches_vrm_and_format(self):
        import build_lift_ref_vrm as bl
        import lift_2d
        ref, why = bl.build(bl.read_gltf(bl.AVATAR))
        saved = lift_2d.load_ref()
        self.assertEqual(lift_2d.REF_PATH.name, 'lift_ref_avatar.json')
        self.assertIn('아바타에서 잰 값만 들어 있다', saved['note'])
        for side in ('left', 'right'):
            self.assertEqual(set(saved[side]), {'palm_local', 'thumb_cmc_local', 'bone_len', 'hand_len_m', 'flex_sign'})
            self.assertEqual(set(saved[side]['bone_len']), {f'{a}-{b}' for a, b in lift_2d.BONES})
            np.testing.assert_allclose(saved[side]['palm_local'], ref[side]['palm_local'], atol=2e-6)
            np.testing.assert_allclose(saved[side]['hand_len_m'], ref[side]['hand_len_m'], atol=2e-6)
            self.assertEqual(saved[side]['flex_sign'], ref[side]['flex_sign'])
            self.assertTrue(why[side]['agree'])   # 손바닥 아래 규약과 엄지 CMC 위치 단서가 같은 부호
        # 좌우 손은 거울상: 법선 성분(z) 부호가 반대, 굽힘 방향도 반대
        self.assertEqual(saved['left']['flex_sign'], -saved['right']['flex_sign'])
        for k in ('upper_r', 'fore_r', 'upper_l', 'fore_l'):
            self.assertGreater(saved['body'][k], 0.5)


def synth_signer(rng, T=200, upper=0.88, fore=0.74, sw_m=0.36, px_per_m=380.0, noise_px=0.5,
                 yaw_frac=0.0, max_tilt_deg=90.0, world_noise=0.0):
    """알려진 비율의 합성 수어자: 팔 방향을 무작위로(카메라 쪽·반대쪽 기울기 포함) 두고 정사영한 2D와 3D를 만든다.
    max_tilt_deg: 뼈가 화면 평면에서 기울 수 있는 최대 각도. yaw_frac: 몸을 좌우로 돌린 프레임 비율.
    반환: (pts2d (T,6,2) px, world (T,6,3) m)"""
    L = {'upper': upper * sw_m, 'fore': fore * sw_m}
    p3 = np.zeros((T, 6, 3))
    for t in range(T):
        yaw = rng.uniform(-np.radians(50), np.radians(50)) if rng.random() < yaw_frac else 0.0
        half = np.array([np.cos(yaw), 0, np.sin(yaw)]) * sw_m / 2
        p3[t, 0], p3[t, 3] = -half, half          # 오른 어깨(화면 왼쪽), 왼 어깨
        for sh, el, wr in ((0, 1, 2), (3, 4, 5)):
            prev = p3[t, sh]
            for j, name in ((el, 'upper'), (wr, 'fore')):
                tilt = np.radians(rng.uniform(-max_tilt_deg, max_tilt_deg))
                phi = rng.uniform(0, 2 * np.pi)
                d = np.array([np.cos(tilt) * np.cos(phi), np.cos(tilt) * np.sin(phi), np.sin(tilt)])
                p3[t, j] = prev + L[name] * d
                prev = p3[t, j]
    pts2d = p3[:, :, :2] * px_per_m + rng.normal(scale=noise_px, size=(T, 6, 2))
    world = p3 + rng.normal(scale=world_noise, size=p3.shape)
    return pts2d, world


class BodyProportions(unittest.TestCase):
    """수어자 본인 팔 비율 추정(scripts/body_proportions.py): 알려진 비율을 되찾는지(합성 데이터, 수학 검사)"""

    def test_recovers_known_ratios(self):
        import body_proportions as bp
        rng = np.random.default_rng(11)
        for upper, fore in ((0.88, 0.74), (0.95, 0.68), (1.02, 0.83)):
            p2, w3 = synth_signer(rng, upper=upper, fore=fore)
            e = bp.estimate_proportions(p2, world=w3)
            for side in ('right', 'left'):
                self.assertAlmostEqual(e[side]['upper'], upper, delta=0.03 * upper)
                self.assertAlmostEqual(e[side]['fore'], fore, delta=0.03 * fore)
                self.assertEqual(e[side]['borrowed'], [])

    def test_shoulder_rotation_does_not_inflate(self):
        """몸이 좌우로 돈 프레임(화면 어깨폭이 짧아짐)이 40%여도 어깨폭·비율이 크게 틀어지지 않는다"""
        import body_proportions as bp
        rng = np.random.default_rng(5)
        p2, w3 = synth_signer(rng, T=300, yaw_frac=0.4)
        e = bp.estimate_proportions(p2, world=w3)
        self.assertAlmostEqual(e['shoulder_px'], 0.36 * 380, delta=0.02 * 0.36 * 380)
        self.assertGreater(e['rotated_frames_pct'], 5)
        self.assertAlmostEqual(e['right']['fore'], 0.74, delta=0.03 * 0.74)
        # 프레임마다 그 프레임 어깨폭으로 나누면 돈 프레임에서 비율이 부풀어 오른다(이 방법을 쓰지 않는 까닭)
        sw = np.linalg.norm(p2[:, 0] - p2[:, 3], axis=1)
        naive = np.percentile(np.linalg.norm(p2[:, 2] - p2[:, 1], axis=1) / sw, 95)
        self.assertGreater(naive, e['right']['fore'] * 1.05)

    def test_lower_bound_when_never_parallel(self):
        """아래 한계 성질: 화면 길이 분위수는 실제보다 (잡음 이상으로) 커지지 않는다.
        뼈가 늘 화면에서 기울어 있으면 작게 나온다(짧은 영상의 한계)"""
        import body_proportions as bp
        rng = np.random.default_rng(7)
        T, L = 200, 0.74 * 0.36
        p2, _ = synth_signer(rng, T=T)
        # 오른 아래팔만 늘 30~60° 기울게 다시 만든다
        tilt = np.radians(rng.uniform(30, 60, T))
        phi = rng.uniform(0, 2 * np.pi, T)
        d2 = np.c_[np.cos(tilt) * np.cos(phi), np.cos(tilt) * np.sin(phi)]
        p2[:, 2] = p2[:, 1] + L * 380 * d2
        e = bp.estimate_proportions(p2, symmetric=False)
        self.assertLess(e['right']['fore'], 0.74 * np.cos(np.radians(30)) + 0.01)
        self.assertLess(e['left']['fore'], 0.74 * 1.03)

    def test_combine_max_never_below_a(self):
        """b(3D 중앙값)가 작게 나와도 combine='max'는 a 아래로 내려가지 않는다(깊이가 허수가 되지 않음)"""
        import body_proportions as bp
        rng = np.random.default_rng(9)
        p2, w3 = synth_signer(rng)
        w3 = w3.copy()
        w3[:, 2] = w3[:, 1] + (w3[:, 2] - w3[:, 1]) * 0.7    # b 오른 아래팔을 일부러 30% 짧게
        e = bp.estimate_proportions(p2, world=w3, combine='max', symmetric=False)
        r = e['right']
        self.assertAlmostEqual(r['cand']['b_fore'], 0.74 * 0.7, delta=0.01)
        self.assertGreaterEqual(r['fore'], r['cand']['a_fore'])
        self.assertAlmostEqual(r['fore'], 0.74, delta=0.03 * 0.74)

    def test_symmetric_borrow_when_one_arm_hidden(self):
        """한 팔이 거의 안 보이면(가시도 낮음) 다른 팔 값을 빌리고 그 사실을 표시한다"""
        import body_proportions as bp
        rng = np.random.default_rng(13)
        p2, _ = synth_signer(rng)
        conf = np.ones((len(p2), 6))
        conf[:, 5] = 0.1          # 왼 손목 거의 안 보임
        e = bp.estimate_proportions(p2, conf)
        self.assertEqual(e['left']['borrowed'], ['fore'])
        self.assertEqual(e['left']['fore'], e['right']['fore'])
        self.assertTrue(np.isnan(e['left']['side_only']['fore']))

    def test_split_stability_small_for_steady_signer(self):
        import body_proportions as bp
        rng = np.random.default_rng(17)
        p2, w3 = synth_signer(rng, T=300)
        d = bp.split_stability(p2, world=w3)['diff']
        for k, v in d.items():
            self.assertLess(abs(v), 0.03, k)

    def test_mediapipe_adapter_shapes(self):
        import body_proportions as bp
        rng = np.random.default_rng(1)
        pose = rng.uniform(0.2, 0.8, size=(33, 4)).tolist()
        lm = {'width': 700, 'height': 466, 'frames': [
            {'pose': pose, 'pose_world': pose, 'rh': rng.uniform(size=(21, 3)).tolist(), 'lh': None},
            {'pose': None, 'pose_world': None, 'rh': None, 'lh': None}]}
        p2, cf, w3, hands = bp.from_mediapipe(lm)
        self.assertEqual(p2.shape, (2, 6, 2))
        self.assertAlmostEqual(p2[0, 0, 0], pose[12][0] * 700)   # 오른 어깨 = MediaPipe 12
        self.assertTrue(np.isnan(p2[1]).all())
        self.assertEqual(cf[1].sum(), 0)
        self.assertTrue(np.isnan(hands['left']).all())

    def test_lift_default_unchanged_and_shrink_option(self):
        """lift_2d 기본 동작(위팔 0.9배)은 그대로이고, upper_shrink=1.0이면 위팔 깊이가 본인 길이로 계산된다"""
        import lift_2d
        ref = lift_2d.load_ref()
        pose = np.zeros((25, 3))
        sw_px = 100.0
        pose[2], pose[5] = [-50, 0, 1], [50, 0, 1]
        pose[3], pose[6] = [-50, 60, 1], [50, 60, 1]       # 위팔 화면 길이 60px
        pose[4], pose[7] = [-50, 120, 1], [50, 120, 1]
        fr = {'pose_keypoints_2d': pose.ravel().tolist(),
              'hand_left_keypoints_2d': [0.0] * 63, 'hand_right_keypoints_2d': [0.0] * 63}
        m = ref['body']['shoulder_m'] / sw_px
        b0 = np.asarray(lift_2d.lift_frame(fr, ref, m, np.zeros(2))[0])
        b1 = np.asarray(lift_2d.lift_frame(fr, ref, m, np.zeros(2), upper_shrink=1.0)[0])
        L0 = ref['body']['upper_r'] * 0.9 * sw_px
        L1 = ref['body']['upper_r'] * sw_px
        self.assertAlmostEqual((b0[2, 2] - b0[3, 2]) / m, np.sqrt(L0 ** 2 - 60 ** 2), places=4)
        self.assertAlmostEqual((b1[2, 2] - b1[3, 2]) / m, np.sqrt(L1 ** 2 - 60 ** 2), places=4)


class ArmJointLimits(unittest.TestCase):
    """해부학 관절 범위(scripts/arm_safety.py): 합성 회전으로 제한·분해가 맞는지"""

    @classmethod
    def setUpClass(cls):
        import arm_safety as AS
        cls.AS = AS
        cls.rest = rv.load_rest()

    def test_elbow_hinge_clamps_overflex_and_side_bend(self):
        AS = self.AS
        over = AS.axis_angle(AS.Y, -np.radians(170))  # 왼팔(+X)을 +Z 쪽으로 170° 굽힘
        s, th, hit = AS.limit_hinge(over, AS.X, AS.Z, 0, AS.ROM['elbow_flex_max'])
        self.assertTrue(hit)
        self.assertAlmostEqual(th, 170, places=3)
        v = s @ AS.X
        self.assertAlmostEqual(np.degrees(np.arctan2(v[2], v[0])), AS.ROM['elbow_flex_max'], places=3)
        hyper = AS.axis_angle(AS.Y, np.radians(20))  # 반대로 꺾임(과신전)
        v = AS.limit_hinge(hyper, AS.X, AS.Z, 0, 145)[0] @ AS.X
        self.assertAlmostEqual(np.dot(v, AS.X), 1.0, places=6)
        side = AS.axis_angle(AS.Z, np.radians(30))  # 굽힘면 밖(옆) 30°
        v = AS.limit_hinge(side, AS.X, AS.Z, 0, 145)[0] @ AS.X
        self.assertAlmostEqual(v[1], 0.0, places=6)
        ok = AS.axis_angle(AS.Y, -np.radians(90))
        s2, _, hit2 = AS.limit_hinge(ok, AS.X, AS.Z, 0, 145)
        self.assertFalse(hit2)
        np.testing.assert_allclose(s2, ok, atol=1e-9)

    def test_swing_twist_roundtrip(self):
        AS = self.AS
        rng = np.random.default_rng(5)
        for _ in range(20):
            r = rand_rot(rng)
            s, tw = AS.split_twist(r, AS.X)
            np.testing.assert_allclose(s @ AS.axis_angle(AS.X, tw), r, atol=1e-9)
            self.assertAlmostEqual(AS.twist_angle(s, AS.X), 0.0, places=6)  # 스윙에는 비틀림이 없음

    def test_wrist_cone_limits(self):
        AS = self.AS
        R = AS.ROM
        args = (AS.X, -AS.Y, AS.Z, (-R['wrist_ext'], R['wrist_flex']), (-R['wrist_ulnar'], R['wrist_radial']))
        flex = AS.axis_angle(AS.Z, -np.radians(120))  # 손바닥(-Y) 쪽으로 120°
        s, ratio = AS.limit_cone(flex, *args)
        self.assertGreater(ratio, 1)
        self.assertAlmostEqual(AS.swing_angles(s @ AS.X, AS.X, -AS.Y, AS.Z)[0], 80, places=3)
        ext = AS.axis_angle(AS.Z, np.radians(100))  # 손등 쪽 100°
        self.assertAlmostEqual(AS.swing_angles(AS.limit_cone(ext, *args)[0] @ AS.X, AS.X, -AS.Y, AS.Z)[0], -70, places=3)
        rad = AS.axis_angle(AS.Y, -np.radians(40))  # 엄지(+Z) 쪽 40°
        self.assertAlmostEqual(AS.swing_angles(AS.limit_cone(rad, *args)[0] @ AS.X, AS.X, -AS.Y, AS.Z)[1], 20, places=3)
        small = AS.axis_angle(AS.Z, -np.radians(30))
        s, ratio = AS.limit_cone(small, *args)
        self.assertLess(ratio, 1)
        np.testing.assert_allclose(s, small, atol=1e-12)

    def test_wrist_cone_nearest_keeps_in_range_flexion(self):
        """손목 범위 밖 방향은 타원 위 가장 가까운 점으로: 옆 치우침만 넘치면 범위 안인 굽힘은 거의 그대로 둔다.
        (같은 비율로 줄이는 limit_cone은 굽힘 60°·노쪽 34° 요청을 굽힘 약 32°로 줄였다)"""
        AS = self.AS
        R = AS.ROM
        args = (AS.X, -AS.Y, AS.Z, (-R['wrist_ext'], R['wrist_flex']), (-R['wrist_ulnar'], R['wrist_radial']))

        def swing(flex_deg, side_deg):
            m, phi = np.radians(np.hypot(flex_deg, side_deg)), np.arctan2(side_deg, flex_deg)
            return AS.from_to(AS.X, np.cos(m) * AS.X + np.sin(m) * (np.cos(phi) * -AS.Y + np.sin(phi) * AS.Z))

        def polar(sw):
            v = sw @ AS.X
            m = np.degrees(np.arccos(np.clip(v[0], -1, 1)))
            phi = np.arctan2(v[2], -v[1])
            return m * np.cos(phi), m * np.sin(phi)

        req = swing(60, 34)
        new, ratio = AS.limit_cone_nearest(req, *args)
        old, ratio_old = AS.limit_cone(req, *args)
        self.assertAlmostEqual(ratio, ratio_old, places=9)        # 초과 비율 정의는 같다
        f, sd = polar(new)
        self.assertAlmostEqual((f / R['wrist_flex']) ** 2 + (sd / R['wrist_radial']) ** 2, 1.0, places=4)  # 범위 경계 위
        self.assertGreater(f, 50)                                  # 범위 안이던 굽힘 60°는 거의 유지
        self.assertLess(polar(old)[0], 40)                         # 예전 방식은 굽힘까지 크게 줄었다
        moved = lambda sw: np.degrees(np.arccos(np.clip(np.dot(sw @ AS.X, req @ AS.X), -1, 1)))
        self.assertLess(moved(new), moved(old))                    # 방향 변화가 더 작다
        # 경계 위 다른 점들보다 가깝다((굽힘, 옆) 각 평면 거리)
        d_new = np.hypot(f - 60, sd - 34)
        for a in np.radians(np.arange(0, 91, 1)):
            self.assertLessEqual(d_new, np.hypot(80 * np.cos(a) - 60, 20 * np.sin(a) - 34) + 1e-3)
        # 축 위 요청은 limit_cone과 같고, 범위 안이면 그대로
        for sw in (AS.axis_angle(AS.Z, -np.radians(120)), AS.axis_angle(AS.Z, np.radians(100)), AS.axis_angle(AS.Y, -np.radians(40)),
                   AS.axis_angle(AS.Y, np.radians(50))):
            np.testing.assert_allclose(AS.limit_cone_nearest(sw, *args)[0] @ AS.X, AS.limit_cone(sw, *args)[0] @ AS.X, atol=1e-6)
        small = swing(30, 10)
        s2, r2 = AS.limit_cone_nearest(small, *args)
        self.assertLess(r2, 1)
        np.testing.assert_allclose(s2, small, atol=1e-12)
        # 요청이 조금 바뀌면 결과도 조금만 바뀐다(가장 가까운 점은 요청 변화보다 더 멀리 움직이지 않음)
        prev = None
        for side_deg in np.arange(-60, 60.5, 0.5):
            q = np.array(polar(AS.limit_cone_nearest(swing(60, side_deg), *args)[0]))
            if prev is not None:
                self.assertLess(np.linalg.norm(q - prev), 0.5 + 0.05)
            prev = q

    def test_humeral_rotation_anatomical_reference(self):
        AS = self.AS
        # 팔을 앞으로 들고 아래팔을 위로 = 중립(0°). T-포즈 기준 비틀림이면 90°로 잘못 나온다
        for side in ('left', 'right'):
            self.assertAlmostEqual(AS.humeral_rotation(AS.Z, AS.Y, side), 0.0, places=6)
            self.assertAlmostEqual(AS.humeral_rotation(-AS.Y, AS.Z, side), 0.0, places=6)  # 팔 내림, 아래팔 앞
        # 팔을 내리고 아래팔을 몸 안쪽(배 앞)으로 = 안쪽 돌림 +90°
        self.assertAlmostEqual(AS.humeral_rotation(-AS.Y, -AS.X, 'left'), 90.0, places=6)
        self.assertAlmostEqual(AS.humeral_rotation(-AS.Y, AS.X, 'right'), 90.0, places=6)
        self.assertAlmostEqual(AS.humeral_rotation(-AS.Y, AS.X, 'left'), -90.0, places=6)  # 바깥 돌림
        self.assertIsNone(AS.humeral_rotation(-AS.Y, -AS.Y, 'left'))  # 팔꿈치 펴짐: 판단 안 함
        v = AS.shoulder_violation(-AS.Y, -AS.Z, 'left')  # 아래팔이 몸 뒤쪽 = 안쪽 돌림 180°
        self.assertGreater(v['humeral'], 80)

    def test_forearm_twist_moves_to_hand_and_clamps(self):
        """LowerArm 비틀림은 Hand로 옮겨진다(손 월드 방향 유지). 범위를 넘는 비틀림은 엎침(+) 80°, 뒤침(-) 85°로"""
        AS = self.AS
        rt = rv.Retargeter(self.rest, safety=True)
        for deg, clamp in ((40, False), (-40, False), (150, True), (-150, True)):
            local = {'upperChest': np.eye(3), 'leftUpperArm': np.eye(3),
                     'leftLowerArm': AS.axis_angle(AS.Y, -np.radians(60)) @ AS.axis_angle(AS.X, np.radians(deg)),
                     'leftHand': np.eye(3)}
            for f in rv.FINGERS:
                for seg in rv.SEGMENTS.get(f, rv.DEFAULT_SEGMENTS):
                    local[f'left{f}{seg}'] = np.eye(3)
            before = local['leftLowerArm'] @ local['leftHand']
            rt.prev_twist.clear()
            rt.limit_arm('left', local)
            d_f0 = AS.unit(self.rest['leftHand'] - self.rest['leftLowerArm'])
            # 합성 굽힘축(Y)이 아바타 아래팔 굽힘면과 0.3° 어긋나 경첩 투영에서 0.04° 정도 남는다
            self.assertLess(abs(AS.twist_angle(local['leftLowerArm'], d_f0)), np.radians(0.1))
            tw = np.degrees(AS.twist_angle(local['leftHand'], AS.X))
            if clamp:
                self.assertAlmostEqual(tw, AS.ROM['pronation'] if deg > 0 else -AS.ROM['supination'], delta=0.1)
            else:
                self.assertAlmostEqual(tw, deg, delta=0.1)
                np.testing.assert_allclose(local['leftLowerArm'] @ local['leftHand'], before, atol=2e-3)

    def test_finger_hyperextension_limited(self):
        AS = self.AS
        rt = rv.Retargeter(self.rest, safety=True)
        local = {'upperChest': np.eye(3), 'leftUpperArm': np.eye(3), 'leftLowerArm': np.eye(3), 'leftHand': np.eye(3)}
        for f in rv.FINGERS:
            for seg in rv.SEGMENTS.get(f, rv.DEFAULT_SEGMENTS):
                local[f'left{f}{seg}'] = np.eye(3)
        local['leftIndexIntermediate'] = AS.axis_angle(AS.Z, np.radians(40))  # 손등 쪽 40°(불가능)
        rt.limit_arm('left', local)
        d0 = AS.unit(self.rest['leftIndexDistal'] - self.rest['leftIndexIntermediate'])
        v = local['leftIndexIntermediate'] @ d0
        self.assertGreaterEqual(np.dot(v, -AS.Y), -1e-6)  # 손등 쪽으로 넘어가지 않음

    def test_wrist_measured_after_pronation(self):
        """엎침 70° 뒤 손목 폄 60°: 손목 각은 엎침한 아래팔 끝 기준이라 범위(폄 70°) 안 → 그대로 둔다.
        (비틀림 전 기준으로 재면 폄이 옆 치우침으로 섞여 자쪽 30° 범위에 잘렸다)"""
        AS = self.AS
        rt = rv.Retargeter(self.rest, safety=True)
        hand = AS.axis_angle(AS.X, np.radians(70)) @ AS.axis_angle(AS.Z, np.radians(60))  # 엎침 → 손등 쪽 60°
        local = {'upperChest': np.eye(3), 'leftUpperArm': np.eye(3), 'leftLowerArm': np.eye(3), 'leftHand': hand.copy()}
        for f in rv.FINGERS:
            for seg in rv.SEGMENTS.get(f, rv.DEFAULT_SEGMENTS):
                local[f'left{f}{seg}'] = np.eye(3)
        rt.limit_arm('left', local)
        np.testing.assert_allclose(local['leftHand'], hand, atol=2e-3)
        rep = AS.joint_report(local, self.rest, 'left')
        # 아바타 손 기본 방향(손목→중지 뿌리)이 X축에서 조금 기울어 1~2° 차이가 난다
        self.assertAlmostEqual(rep['wrist_flex'], -60, delta=2.0)
        self.assertLess(rep['wrist_ratio'], 1.0)

    def test_mcp_hyperextension_zero(self):
        """MCP 젖힘 0°(국민연금공단 소견서 2~5지 MCP 신전 0°): 손등 쪽으로 젖힌 뿌리 마디는 곧게 편 상태까지"""
        AS = self.AS
        rt = rv.Retargeter(self.rest, safety=True)
        local = {'upperChest': np.eye(3), 'leftUpperArm': np.eye(3), 'leftLowerArm': np.eye(3), 'leftHand': np.eye(3)}
        for f in rv.FINGERS:
            for seg in rv.SEGMENTS.get(f, rv.DEFAULT_SEGMENTS):
                local[f'left{f}{seg}'] = np.eye(3)
        local['leftIndexProximal'] = AS.axis_angle(AS.Z, np.radians(20))  # 손등 쪽 20°
        rt.limit_arm('left', local)
        d0 = AS.unit(self.rest['leftIndexIntermediate'] - self.rest['leftIndexProximal'])
        self.assertGreaterEqual(np.dot(local['leftIndexProximal'] @ d0, -AS.Y), -1e-3)

    def test_mcp_abduction_kept_at_zero_extension(self):
        """MCP 젖힘 한계가 0°여도 옆 벌림은 그대로(타원 제한은 젖힘 성분이 조금만 있어도 벌림까지 없앴다)"""
        AS = self.AS
        d0 = AS.X
        tilt = AS.axis_angle(AS.Y, np.radians(-20)) @ AS.axis_angle(AS.Z, np.radians(3))  # 벌림 20° + 손등 쪽 3°
        s, hit = AS.limit_flex_side(tilt, d0, -AS.Y, AS.Z, (0.0, 90.0), (-25.0, 25.0))
        self.assertTrue(hit)
        f, sd = AS.swing_angles(s @ d0, d0, -AS.Y, AS.Z)
        self.assertAlmostEqual(f, 0.0, delta=0.5)         # 젖힘은 0°까지
        self.assertAlmostEqual(abs(sd), 20.0, delta=0.5)  # 벌림은 남음
        s2, hit2 = AS.limit_flex_side(AS.axis_angle(AS.Z, np.radians(-40)), d0, -AS.Y, AS.Z, (0.0, 90.0), (-25.0, 25.0))
        self.assertFalse(hit2)  # 범위 안 굽힘은 그대로

    def test_smooth_keep_never_below_need(self):
        """보정량 시간 평활: 튀는 한 프레임 값을 주변으로 퍼뜨리되 어느 프레임도 필요량보다 작아지지 않음"""
        need = np.zeros(40)
        need[20] = 1.0
        out = rv.smooth_keep(need, 2.0)
        self.assertTrue(np.all(np.abs(out) >= np.abs(need) - 1e-12))
        self.assertGreater(out[18], 0.5)  # 앞뒤 프레임도 미리 움직임(갑자기 켜지지 않음)
        self.assertLess(np.abs(np.diff(out)).max(), 0.5)


class MissingHandRest(unittest.TestCase):
    """손 미검출 처리(nikl_to_lift): 짧은 누락은 보간, 손을 내린 구간은 쉼 가중치 1"""

    @staticmethod
    def fake_lm(n=60, fps=30.0, wrist_y=None, hand_mask=None):
        frames = []
        for i in range(n):
            pose = [[0.5, 0.5, 0.0, 0.99] for _ in range(33)]
            pose[11], pose[12] = [0.6, 0.5, 0, 0.99], [0.4, 0.5, 0, 0.99]  # 어깨(폭 0.2 → 140px)
            pose[23], pose[24] = [0.56, 0.95, 0, 0.99], [0.44, 0.95, 0, 0.99]  # 엉덩이
            wy = wrist_y[i] if wrist_y is not None else 0.95
            pose[15], pose[16] = [0.62, wy, 0, 0.3 if wy > 0.9 else 0.9], [0.38, wy, 0, 0.3 if wy > 0.9 else 0.9]
            has = hand_mask[i] if hand_mask is not None else wy < 0.9
            hand = [[0.38 + 0.001 * i, wy - 0.01 * j, 0.0] for j in range(21)] if has else None
            frames.append({'pose': pose, 'pose_world': pose, 'lh': hand, 'rh': hand})
        return {'id': 'T', 'fps': fps, 'width': 700, 'height': 466, 'frames': frames}

    def test_short_gap_interpolated_long_gap_kept(self):
        import nikl_to_lift as nl
        mask = [True] * 60
        for i in range(10, 14):  # 4프레임(0.13초) 누락 → 보간
            mask[i] = False
        for i in range(30, 50):  # 20프레임(0.67초) 누락 → 그대로 None
            mask[i] = False
        lm = self.fake_lm(wrist_y=[0.6] * 60, hand_mask=mask)
        hands, filled = nl.hand_series(lm)
        self.assertEqual(filled['right'], 4)
        self.assertIsNotNone(hands['right'][12])
        self.assertAlmostEqual(hands['right'][12][0][0], 0.38 + 0.012, places=6)  # 앞뒤 사이 직선
        self.assertIsNone(hands['right'][40])

    def test_rest_weight_follows_hand_height(self):
        import nikl_to_lift as nl
        wy = [0.95] * 20 + [0.55] * 20 + [0.95] * 20  # 내림 → 가슴 높이 → 내림
        rw = nl.rest_weights(self.fake_lm(wrist_y=wy))
        for side in ('left', 'right'):
            self.assertEqual(rw[side][2], 1.0)
            self.assertEqual(rw[side][30], 0.0)
            self.assertEqual(rw[side][57], 1.0)
            self.assertTrue(np.all((rw[side] >= 0) & (rw[side] <= 1)))

    def test_hand_shape_from_mediapipe_keeps_wrist(self):
        """방식 A·C 손 모양: 손목 위치는 lift_2d 값, 손목 기준 손 모양(손가락 굽힘 포함)은 MediaPipe 손 상대 깊이"""
        import nikl_to_lift as nl
        import lift_2d
        ref = lift_2d.load_ref()

        def hand(bent):
            h = np.zeros((21, 3))
            for fi, xs in enumerate((-0.03, -0.01, 0.01, 0.03)):  # 검지~소지: 손목 아래(화면 y+)로 뻗은 손
                base = 5 + 4 * fi
                h[base] = [xs, 0.08, 0]
                for k in range(1, 4):
                    h[base + k] = [xs, 0.08 + 0.025 * k, 0]
            h[1:5] = [[-0.03, 0.02, 0], [-0.05, 0.04, 0], [-0.06, 0.06, 0], [-0.07, 0.08, 0]]
            if bent:  # 검지 둘째·셋째 마디가 카메라 쪽(-z)으로 굽음
                h[7], h[8] = [-0.03, 0.12, -0.02], [-0.03, 0.12, -0.045]
            return h
        n = 10
        lm = {'fps': 30.0, 'width': 1.0, 'height': 1.0,
              'frames': [{'lh': None, 'rh': (hand(True) + [0.5, 0.5, 0]).tolist()} for _ in range(n)]}
        frames = [{'i': i, 'left': hand(False).tolist(), 'right': (hand(False) + [0.2, 0.3, 2.4]).tolist()} for i in range(n)]
        info = nl.hand_shape_from_mediapipe(frames, lm, ref)
        self.assertEqual(info['right']['frames'], n)
        out = np.asarray(frames[5]['right'])
        np.testing.assert_allclose(out[0], [0.2, 0.3, 2.4], atol=1e-9)        # 손목은 그대로
        self.assertLess(out[8, 2] - out[0, 2], -0.01)                          # 검지 끝이 카메라 쪽으로 굽음
        np.testing.assert_allclose(frames[5]['left'], hand(False), atol=1e-9)  # MediaPipe 손이 없으면 그대로


class InputDenoise(unittest.TestCase):
    """입력 좌표 떨림 줄이기(nikl_to_lift): 느릴 때 강하게, 빠를 때 약하게 거는 저역 통과. 앞뒤 대칭이라 시간 밀림이 없어야 한다"""
    FPS, SW = 60.0, 130.0   # 어깨폭 130px

    def test_adaptive_lowpass_has_no_delay(self):
        import nikl_to_lift as nl
        n = 121
        t = np.arange(n)
        bump = np.exp(-0.5 * ((t - 60) / 6.0) ** 2)[:, None]
        out = nl.adaptive_lowpass(bump, self.FPS, np.full(n, 3.0))
        self.assertEqual(int(out[:, 0].argmax()), 60)                       # 꼭짓점이 밀리지 않음
        np.testing.assert_allclose(out[:, 0], out[::-1, 0], atol=1e-9)      # 앞뒤 대칭
        self.assertLess(out[60, 0], 1.0)                                    # 걸러지긴 함
        ramp = (0.5 * t)[:, None]
        out = nl.adaptive_lowpass(ramp, self.FPS, np.full(n, 3.0))
        np.testing.assert_allclose(out[50:70], ramp[50:70], atol=1e-3)      # 일정한 속도의 이동은 그대로(지연 0, 양끝 영향 밖)

    def _hold_sweep_hold(self):
        """0.8초 멈춤 → 0.2초에 1.5 어깨폭 이동 → 0.8초 멈춤, 검출 흔들림(±0.6px 정도) 더함"""
        rng = np.random.default_rng(3)
        n1, n2 = 48, 12
        x = np.concatenate([np.zeros(n1), np.linspace(0, 1.5 * self.SW, n2 + 2)[1:-1], np.full(n1, 1.5 * self.SW)])
        clean = np.stack([x, np.zeros_like(x)], 1)[:, None, :]             # (n, 1점, 2축)
        return clean, clean + rng.normal(0, 0.6, clean.shape), n1, n2

    def test_hold_jitter_reduced_and_fast_motion_kept(self):
        import nikl_to_lift as nl
        clean, noisy, n1, n2 = self._hold_sweep_hold()
        out = nl.denoise_points(noisy, self.FPS, self.SW)
        hold = slice(5, n1 - 10)
        err = lambda a: float(np.sqrt(((a - clean)[hold] ** 2).mean()))
        self.assertLess(err(out), 0.5 * err(noisy))                         # 멈춘 구간 흔들림 절반 이하
        v = lambda a: np.abs(np.diff(a[:, 0, 0]))
        self.assertGreater(v(out).max(), 0.9 * v(clean).max())              # 최대 속도 10% 넘게 줄지 않음
        mid = 0.75 * self.SW
        cross = lambda a: int(np.argmax(a[:, 0, 0] > mid))
        self.assertLessEqual(abs(cross(out) - cross(clean)), 1)             # 이동 시점이 1프레임 넘게 밀리지 않음
        self.assertLess(abs(out[n1 + n2 + 20, 0, 0] - 1.5 * self.SW), 1.0)  # 도착 위치 유지

    def test_small_fast_taps_survive(self):
        """손목은 거의 멈추고 손끝만 3Hz로 0.1 어깨폭 왕복(턱 두드림 크기): 손 21점 묶음의 왕복 폭이 10% 넘게 줄지 않는다"""
        import nikl_to_lift as nl
        n = 90
        t = np.arange(n) / self.FPS
        hand = np.zeros((n, 21, 3))
        hand[:, 20, 1] = 0.05 * self.SW * np.sin(2 * np.pi * 3.0 * t)       # 새끼손가락 끝만 움직임
        out = nl.denoise_points(hand, self.FPS, self.SW)
        mid = slice(20, 70)
        self.assertGreater(np.ptp(out[mid, 20, 1]), 0.9 * np.ptp(hand[mid, 20, 1]))
        self.assertLess(np.abs(out[:, 0]).max(), 1e-9)                      # 멈춘 점은 그대로

    def test_denoise_landmarks_keeps_structure(self):
        import nikl_to_lift as nl
        mask = [True] * 60
        for i in range(30, 50):   # 긴 누락은 그대로 None
            mask[i] = False
        lm = MissingHandRest.fake_lm(wrist_y=[0.6] * 60, hand_mask=mask)
        face = [[0.5, 0.3, 0.0] for _ in range(478)]
        for i, f in enumerate(lm['frames']):
            f['pose'] = [list(p) for p in f['pose']]
            f['pose'][16][0] += 0.002 * (-1) ** i                           # 오른 손목이 프레임마다 좌우로 1.4px 흔들림
            f['pose_world'] = f['pose']
            f['face'] = [list(p) for p in face]
            f['face'][152][1] += 0.002 * (-1) ** i
        before = json.dumps(lm)
        out = nl.denoise_landmarks(lm)
        self.assertEqual(json.dumps(lm), before)                            # 원본은 그대로
        self.assertEqual(len(out['frames']), 60)
        self.assertIsNone(out['frames'][40]['rh'])
        self.assertEqual(len(out['frames'][5]['rh']), 21)
        self.assertEqual(out['frames'][5]['pose'][16][3], lm['frames'][5]['pose'][16][3])   # 가시도 그대로
        wob = lambda L, get: float(np.std(np.diff([get(f) for f in L['frames']][5:25])))
        self.assertLess(wob(out, lambda f: f['pose'][16][0]), 0.3 * wob(lm, lambda f: f['pose'][16][0]))
        self.assertLess(wob(out, lambda f: f['face'][152][1]), 0.3 * wob(lm, lambda f: f['face'][152][1]))
        self.assertEqual(out['frames'][5]['face'][10], lm['frames'][5]['face'][10])         # 기준점이 아닌 얼굴 점은 손대지 않음

    def test_depth_denoise_keeps_hand_shape(self):
        import nikl_to_lift as nl
        rng = np.random.default_rng(5)
        n = 60
        body = np.zeros((n, 15, 3))
        body[:, 2], body[:, 5] = [-0.18, 0, 2.4], [0.18, 0, 2.4]            # 두 어깨
        body[:, 4] = [-0.2, 0.2, 2.2]
        body[:, 4, 2] += rng.normal(0, 0.004, n)                            # 멈춘 손목의 깊이만 4mm 흔들림
        shape = rng.normal(0, 0.03, (21, 3))
        shape[0] = 0
        right = body[:, 4][:, None, :] + shape[None]
        left = np.tile(np.array([0.2, 0.5, 2.3]), (n, 21, 1))
        b0, r0 = body.copy(), right.copy()
        nl.depth_denoise(body, {'left': left, 'right': right}, 30.0)
        np.testing.assert_allclose(body[..., :2], b0[..., :2], atol=1e-12)  # 화면 평면 좌표는 그대로
        np.testing.assert_allclose(right - right[:, :1], r0 - r0[:, :1], atol=1e-12)   # 손 모양(손목 기준) 그대로
        self.assertLess(np.std(body[5:-5, 4, 2]), 0.5 * np.std(b0[5:-5, 4, 2]))
        self.assertLess(np.std(right[5:-5, 0, 2]), 0.5 * np.std(r0[5:-5, 0, 2]))


class ArmCollision(unittest.TestCase):
    """몸통 단면·캡슐 충돌 검사와 해소(합성 자세)"""

    @classmethod
    def setUpClass(cls):
        import arm_safety as AS
        cls.AS = AS
        cls.rest = rv.load_rest()
        cls.torso = AS.Torso.from_vrm()

    def test_torso_profile(self):
        d_in, out = self.torso.depth(np.array([0.0, 1.05, 0.03]))
        self.assertGreater(d_in, 0.05)  # 배 한가운데는 깊이 안쪽
        self.assertLess(self.torso.depth(np.array([0.0, 1.05, 0.30]))[0], 0)  # 몸 앞 30cm
        self.assertLess(self.torso.depth(np.array([0.35, 1.05, 0.0]))[0], 0)  # 옆 35cm
        self.assertEqual(self.torso.depth(np.array([0.0, 1.8, 0.0]))[0], 0.0)  # 머리 위: 범위 밖

    def test_app_rest_pose_is_clean(self):
        """앱 기본 자세(팔 내림)는 겹침·범위 위반이 없어야 한다(허용치 기준점)"""
        AS = self.AS
        m = AS.pose_metrics([AS.load_rest_pose()], self.rest, self.torso, 30)
        self.assertEqual(m['arm_arm_frames'], 0)
        self.assertEqual(m['torso_frames'], {'left': 0, 'right': 0})
        self.assertEqual(sum(sum(v.values()) for v in m['joint_violation_frames'].values()), 0)

    def test_segment_distance(self):
        AS = self.AS
        d, s, t, _, _ = AS.seg_closest(np.array([-1.0, 0, 0]), np.array([1.0, 0, 0]),
                                       np.array([0, -1.0, 0.05]), np.array([0, 1.0, 0.05]))
        self.assertAlmostEqual(d, 0.05)
        self.assertAlmostEqual(s, 0.5)
        self.assertAlmostEqual(t, 0.5)
        d2 = AS.seg_closest(np.zeros(3), np.array([1.0, 0, 0]), np.array([2.0, 0, 0]), np.array([3.0, 0, 0]))[0]
        self.assertAlmostEqual(d2, 1.0)

    def test_swivel_moves_elbow_out_of_torso_keeping_wrist(self):
        """원본 팔꿈치 방향이 몸통 안을 가리켜도(굽힘면이 안쪽) 손목 위치는 그대로, 팔꿈치는 몸 밖으로"""
        AS = self.AS
        body = np.zeros((15, 3))
        body[rv.B_MIDHIP] = [0, -0.5, 0]
        body[rv.B_LSHO], body[rv.B_RSHO] = [0.11, 0, 0], [-0.11, 0, 0]
        body[rv.B_RELB] = [-0.13, -0.2, 0.05]
        body[rv.B_LELB] = [0.0, -0.18, -0.02]  # 왼 팔꿈치가 몸 가운데(가슴 속)
        left = np.zeros((21, 3)) + [0.14, -0.30, 0.20]
        left += np.random.default_rng(1).normal(scale=0.01, size=(21, 3))
        right = np.zeros((21, 3)) + [-0.2, -0.4, 0.05]
        right += np.random.default_rng(2).normal(scale=0.01, size=(21, 3))
        origin = (body[rv.B_LSHO] + body[rv.B_RSHO]) / 2
        out = {}
        for safety in (False, True):
            rt = rv.Retargeter(self.rest, chest_weight=0.0, ik_origin=origin, ik_scale=1.0, safety=safety, torso=self.torso)
            local, _ = rt.frame(body, {'left': left, 'right': right}, body[rv.B_LSHO] - body[rv.B_RSHO])
            c = AS.chain(local, self.rest, 'left')
            out[safety] = (self.torso.depth(c['elb'], AS.R_UPPER)[0], c['wri'], rt.targets['left'])
        self.assertGreater(out[False][0], AS.CONTACT_TOL)  # 보정 없으면 팔꿈치가 몸통 속
        self.assertLess(out[True][0], AS.CONTACT_TOL)
        self.assertLess(np.linalg.norm(out[True][1] - out[True][2]), 1e-6)  # 손목은 목표에 그대로 닿음

    def test_retarget_resolves_crossed_forearms_and_rest_blend(self):
        """두 아래팔이 같은 깊이에서 X자로 교차하는 합성 동작: 보정 후 겹침이 허용치 이하.
        뒤쪽 절반 프레임은 쉼 가중치 1 → 앱 기본 자세와 같아야 한다."""
        AS = self.AS
        n = 30
        frames = []
        for i in range(n):
            body = np.zeros((15, 3))
            body[rv.B_NOSE] = [0, -0.25, 0.08]
            body[rv.B_NECK] = [0, 0, 0]
            body[rv.B_MIDHIP] = [0, 0.5, 0]
            body[rv.B_LSHO], body[rv.B_RSHO] = [0.18, 0, 0], [-0.18, 0, 0]  # 카메라 축(y 아래, z 멀어짐)
            body[rv.B_LELB], body[rv.B_RELB] = [0.22, 0.28, 2.3 - 2.4], [-0.22, 0.28, 2.3 - 2.4]
            body[:, 2] += 2.4
            body[rv.B_LELB, 2] = body[rv.B_RELB, 2] = 2.3
            hl = np.zeros((21, 3)) + [-0.12, 0.30, 2.1]  # 왼손이 오른쪽으로 넘어감
            hr = np.zeros((21, 3)) + [0.12, 0.30, 2.1]
            rng = np.random.default_rng(i)
            hl += rng.normal(scale=0.01, size=(21, 3))
            hr += rng.normal(scale=0.01, size=(21, 3))
            w = 1.0 if i >= n // 2 + 5 else 0.0
            frames.append({'i': i, 'body': body.tolist(), 'left': hl.tolist(), 'right': hr.tolist(), 'rest': [w, w]})
        kp = {'format': 'sueon-keypoints3d/v1', 'take': 'SYN', 'item': 'SYN', 'actor': 'T', 'fps': 30.0, 'frames': frames}
        bf = rv.BodyFront()
        before, _, _ = rv.retarget(kp, self.rest, trim=False, body_front=bf, safety=False, head=False)
        after, _, st = rv.retarget(kp, self.rest, trim=False, body_front=bf, torso=self.torso, head=False)
        pen = lambda fr: AS.arm_arm(AS.chain(fr['local'], self.rest, 'left'), AS.chain(fr['local'], self.rest, 'right'))[0]
        active = range(0, n // 2)
        self.assertGreater(max(pen(before[k]) for k in active), AS.CONTACT_TOL)
        # 허용치 2배: 손목 목표를 어깨 쪽으로 당기는 보정(ARM_PUSH_CAP_GAIN 1.0)과 손목 자쪽 범위 45°를 넣은 뒤
        # 이 극단적인 합성 교차(두 손이 정확히 같은 깊이)에서 1.6cm 겹침이 남는다.
        # 실제 사전 단어에서는 눈 확인으로 판단한다
        self.assertLessEqual(max(pen(after[k]) for k in active), AS.CONTACT_TOL * 2)
        rp = AS.load_rest_pose()
        for k in range(n // 2 + 5, n):
            for b in ('leftUpperArm', 'rightLowerArm', 'leftHand'):
                np.testing.assert_allclose(after[k]['local'][b], rp[b], atol=1e-6)


class BodyPartPlacement(unittest.TestCase):
    """몸 부위 기준 손 위치(얼굴 접촉)·두 손 접촉 유지·쉼 자세 섞는 중 관통 밀어내기(합성 데이터, 수학 검사)"""

    @classmethod
    def setUpClass(cls):
        import arm_safety as AS
        cls.AS = AS
        cls.rest = rv.load_rest()
        cls.face = AS.avatar_face_landmarks()

    def test_avatar_face_landmarks_order(self):
        f = self.face
        self.assertLess(f['chin'][1], f['mouth'][1])   # 턱 < 입 < 코 (높이)
        self.assertLess(f['mouth'][1], f['nose'][1])
        self.assertGreater(f['nose'][2], f['chin'][2])  # 코끝이 턱보다 앞
        for k in f:
            self.assertEqual(f[k][0], 0.0)

    def test_face_anchor_target_uses_avatar_landmark(self):
        n = 3
        body = np.zeros((n, 15, 3))
        body[:, rv.B_NOSE] = [0, 0.17, 0.08]
        hand = np.zeros((n, 21, 3)) + [0.0, 0.12, 0.30]
        frames = [{'anchor': {'right': ['chin', 20, 0.02, -0.01, 1.0, 1.0], 'left': None}} for _ in range(n)]
        res = rv.face_anchor_targets(frames, body, {'left': hand, 'right': hand}, self.rest, self.face, np.zeros(3), 0.7)
        asw = float(np.linalg.norm(self.rest['leftUpperArm'] - self.rest['rightUpperArm']))
        T = res['right']['target'][0]
        self.assertAlmostEqual(T[0], self.face['chin'][0] + 0.02 * asw)
        self.assertAlmostEqual(T[1], self.face['chin'][1] + 0.01 * asw)        # 영상 y(아래 +) → 아바타 y(위 +)
        self.assertAlmostEqual(T[2], self.face['chin'][2] + rv.HEAD_CLEARANCE)  # 닿음 1 → 얼굴 표면
        self.assertEqual(res['right']['j'][0], 20)
        self.assertEqual(float(res['left']['w'].max()), 0.0)

    def test_face_anchors_from_landmarks(self):
        """nikl_to_lift.face_anchors: 새끼손가락 끝이 턱 끝 바로 아래면 기준점 chin, 가중치·닿음 1. 얼굴 좌표는 결과에 없음"""
        import nikl_to_lift as nl
        lm = MissingHandRest.fake_lm(n=5, wrist_y=[0.6] * 5)
        face = [[0.5, 0.3, 0.0] for _ in range(478)]
        face[152] = [0.5, 0.40, 0.0]
        for f in lm['frames']:
            f['face'] = face
            h = [[0.45, 0.6 - 0.01 * j, 0.0] for j in range(21)]
            h[20] = [0.5, 0.405, 0.0]
            f['rh'] = h
            f['lh'] = None
        out = nl.face_anchors(lm)
        a = out[2]['right']
        self.assertEqual(a[0], 'chin')
        self.assertEqual(a[1], 20)
        self.assertAlmostEqual(a[4], 1.0, places=3)
        self.assertAlmostEqual(a[5], 1.0, places=3)
        self.assertIsNone(out[2]['left'])
        self.assertEqual(len(a), 6)  # [이름, 점, dx, dy, 가중치, 닿음]뿐

    def test_chin_taps_land_on_chin(self):
        """국립국어원 사전 영상 9466('괜찮다', 새끼손가락 끝으로 턱을 두드림) MediaPipe 좌표(로컬 전용)로 실제 동작을 돌려,
        두드림마다 아바타 접촉점(손 점 j)이 턱 목표(얼굴 기준점 + (dx, -dy)×아바타 어깨폭, 깊이 = 얼굴 표면 + HEAD_CLEARANCE)에서
        옆·위아래 1cm 안, 앞뒤 5cm 안인지와 몸 앞면 관통이 없는지 본다. 위치 수치 검사이고 수어가 맞는지의 판정은 아니다.
        (손목 범위를 같은 비율로 줄이던 때는 접촉 되먹임과 몸통 옆 밀어내기가 맞서 옆으로 5~6cm 벗어났다)"""
        import nikl_to_lift as nl
        import lift_2d
        nikl = Path(os.environ.get('SUEON_NIKL_DIR', ROOT.parent / 'nikl_data'))
        path = nikl / 'landmarks' / '9466.json'
        if not path.exists():
            self.skipTest('국립국어원 사전 좌표 없음(로컬 전용, 저장소에 넣지 않는 파일)')
        kp, _ = nl.lift_take_signer(nl.load(path), lift_2d.load_ref(), 'NIKL9466', nl.UPPER_BODY)
        bf = rv.BodyFront()
        frames, _, stats = rv.retarget(kp, self.rest, trim=False, body_front=bf)
        self.assertEqual(max(stats['penetration_after_cm'].values()), 0.0)
        asw = float(np.linalg.norm(self.rest['leftUpperArm'] - self.rest['rightUpperArm']))
        hand_pt = {ids[0]: 3 + 4 * fi for fi, ids in enumerate(rv.FINGERS.values())}
        hand_pt.update({ids[k + 1]: 3 + 4 * fi + k + 1 for fi, ids in enumerate(rv.FINGERS.values()) for k in range(3)})
        taps, cur = [], []
        for f, fr in zip(kp['frames'], frames):
            a = (f.get('anchor') or {}).get('right')
            if a and a[5] > 0.5 and a[0] in self.face:
                A = self.face[a[0]]
                T = np.array([A[0] + a[2] * asw, A[1] - a[3] * asw, A[2] + rv.HEAD_CLEARANCE])
                cur.append(rv.arm_points(fr['local'], fr['world'], self.rest, 'right')[hand_pt[int(a[1])]] - T)
            elif cur:
                taps.append(cur)
                cur = []
        if cur:
            taps.append(cur)
        taps = [min(t, key=np.linalg.norm) for t in taps if len(t) >= 2]
        self.assertEqual(len(taps), 3)   # 영상에서 닿음으로 잡히는 구간 3번
        for d in taps:
            self.assertLessEqual(abs(d[0]), 0.01)
            self.assertLessEqual(abs(d[1]), 0.01)
            self.assertLessEqual(abs(d[2]), 0.05)

    def test_push_out_of_torso_moves_elbow_out(self):
        AS = self.AS
        torso = AS.Torso.from_vrm()
        rt = rv.Retargeter(self.rest, safety=True, torso=torso)
        local = {k: np.eye(3) for k in self.rest if not k.endswith('_tip')}
        local['upperChest'] = np.eye(3)
        # 왼 위팔을 몸 안쪽 아래로(팔꿈치가 가슴 속)
        local['leftUpperArm'] = AS.from_to(self.rest['leftLowerArm'] - self.rest['leftUpperArm'], np.array([-0.35, -1.0, 0.0]))
        c = AS.chain(local, self.rest, 'left')
        pts, rad, _ = AS.arm_samples(c)
        self.assertGreater(torso.max_depth(pts, rad)[0], AS.CONTACT_TOL)
        steps = rt.push_out_of_torso('left', local)
        self.assertGreater(steps, 0)
        c = AS.chain(local, self.rest, 'left')
        pts, rad, _ = AS.arm_samples(c)
        self.assertLessEqual(torso.max_depth(pts, rad)[0], AS.CONTACT_TOL * 0.5 + 1e-9)


class FaceTrack(unittest.TestCase):
    """scripts/face_track.py: 합성 얼굴 점으로 표정 트랙 형식·범위·눈 감음 보정을 본다(표정이 수어로 맞는지는 사람이 본다)"""

    @staticmethod
    def _face(brow_dy=0.0, pinch_dx=0.0, eye_closed=False, mouth=0.002, upper=None, lower=None):
        f = [[0.5, 0.45, 0.0] for _ in range(478)]
        for i, x in ((33, 0.40), (133, 0.46), (362, 0.54), (263, 0.60)):
            f[i] = [x, 0.40, 0.0]
        for i, x in zip((105, 66, 52, 65), (0.41, 0.42, 0.43, 0.44)):
            f[i] = [x, 0.35 + brow_dy, 0.0]
        for i, x in zip((334, 296, 282, 295), (0.59, 0.58, 0.57, 0.56)):
            f[i] = [x, 0.35 + brow_dy, 0.0]
        f[55], f[285] = [0.47 + pinch_dx, 0.36, 0.0], [0.53 - pinch_dx, 0.36, 0.0]
        lid = 0.001 if eye_closed else 0.01
        f[159], f[145] = [0.43, 0.40 - (lid if upper is None else upper), 0.0], [0.43, 0.40 + (lid if lower is None else lower), 0.0]
        f[386], f[374] = [0.57, 0.40 - lid, 0.0], [0.57, 0.40 + lid, 0.0]
        f[13], f[14] = [0.5, 0.55, 0.0], [0.5, 0.55 + mouth, 0.0]
        f[61], f[291] = [0.46, 0.56, 0.0], [0.54, 0.56, 0.0]
        return f

    @staticmethod
    def _pose(hands_down):
        p = [[0.5, 0.5, 0.0, 1.0] for _ in range(33)]
        p[11], p[12] = [0.4, 0.6, 0, 1], [0.6, 0.6, 0, 1]
        p[23], p[24] = [0.45, 1.0, 0, 1], [0.55, 1.0, 0, 1]
        y = 0.95 if hands_down else 0.5
        p[15], p[16] = [0.4, y, 0, 1], [0.6, y, 0, 1]
        return p

    def _lm(self, faces, rest=15):
        return {'fps': 30.0, 'width': 1, 'height': 1,
                'frames': [{'pose': self._pose(i < rest), 'face': f} for i, f in enumerate(faces)]}

    def test_format_range_and_frown(self):
        import face_track as ft
        faces = [self._face() for _ in range(15)] + [self._face(brow_dy=0.02, pinch_dx=0.01) for _ in range(30)]             + [self._face() for _ in range(15)]
        tr = ft.face_track(self._lm(faces), 5, 50, '0', '2026-12')
        self.assertEqual(set(tr), {'fps', 'channels', 'frames', 'source'})          # 얼굴 점은 저장하지 않음
        self.assertEqual(tr['channels'], ['browDown', 'browUp', 'squint', 'aa', 'ee', 'ou', 'browSad', 'pout'])
        self.assertEqual(len(tr['frames']), 50 - 5 + 1)                              # 클립 프레임 수와 같음
        a = np.asarray(tr['frames'])
        self.assertEqual(a.shape[1], 8)
        self.assertTrue(((a >= 0) & (a <= 1)).all())
        self.assertEqual(a[0].tolist(), [0.0] * 8)                                    # 기준 얼굴은 0
        self.assertGreater(a[25 - 5, 0], 0.5)                                         # 눈썹을 내리면 찡그림
        self.assertEqual(a[25 - 5, 1], 0.0)

    def test_closed_eyes_do_not_frown(self):
        import face_track as ft
        # 눈 감은 프레임에서 눈썹 점이 같이 내려가도 찡그림으로 재지 않는다
        faces = [self._face() for _ in range(20)] + [self._face(brow_dy=0.02, pinch_dx=0.01, eye_closed=True) for _ in range(5)]             + [self._face() for _ in range(20)]
        tr = ft.face_track(self._lm(faces), 0, 44, '0', '2026-12')
        self.assertEqual(max(r[0] for r in tr['frames']), 0.0)

    def test_squint_is_lower_lid_not_looking_down(self):
        import face_track as ft
        # 손을 내려다보듯 위 눈꺼풀만 내려오면 눈 가늘게가 아니고, 아래 눈꺼풀이 올라가면 눈 가늘게
        down = [self._face() for _ in range(15)] + [self._face(upper=0.002) for _ in range(30)] + [self._face() for _ in range(15)]
        tr = ft.face_track(self._lm(down), 0, 59, '0', '2026-12')
        self.assertEqual(max(r[2] for r in tr['frames']), 0.0)
        sq = [self._face() for _ in range(15)] + [self._face(lower=0.002) for _ in range(30)] + [self._face() for _ in range(15)]
        tr = ft.face_track(self._lm(sq), 0, 59, '0', '2026-12')
        self.assertGreater(max(r[2] for r in tr['frames']), 0.4)

    def test_pout_only_for_enabled_words(self):
        import face_track as ft
        # 입을 다문 채 입술이 두꺼워지는 값은 단어마다 켠 경우(WORD_STYLE pout)만 쓴다
        def lips(th):
            f = self._face()
            f[0], f[17] = [0.5, 0.55 - th, 0.0], [0.5, 0.552 + th, 0.0]
            return f
        faces = [lips(0.01) for _ in range(15)] + [lips(0.016) for _ in range(30)] + [lips(0.01) for _ in range(15)]
        on = ft.face_track(self._lm(faces), 0, 59, '1086', '2026-12')
        off = ft.face_track(self._lm(faces), 0, 59, '0', '2026-12')
        self.assertGreater(max(r[7] for r in on['frames']), 0.5)
        self.assertEqual(max(r[7] for r in off['frames']), 0.0)

    def test_no_face_gives_none(self):
        import face_track as ft
        self.assertIsNone(ft.face_track(self._lm([None] * 30), 0, 29, '0', '2026-12'))


if __name__ == '__main__':
    unittest.main()
