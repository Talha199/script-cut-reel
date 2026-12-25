"""Face detection shared by face.py and recenter.py.

YuNet (OpenCV's DNN face detector, cv2.FaceDetectorYN, model in <skill>/models/) by default: in OpenCV's
own comparison it is about 5x faster than the Haar cascade and finds faces Haar misses, and it returns
eye landmarks, so the eye line no longer has to be guessed from the box. Falls back to the Haar cascade
(bundled with opencv-python) when the model file or FaceDetectorYN is missing; SCR_FACE=haar forces it.

    det = FaceDetector(w, h)          # size of the frames you will pass in
    faces = det(frame_bgr)            # [{cx, cy, w, top, bottom, chin, eyes, score}], fractions of the frame
"""
import os
import cv2

MODEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "models", "face_detection_yunet_2023mar.onnx")


class FaceDetector:
    def __init__(self, w, h, score=0.7):
        self.w, self.h = w, h
        self.kind = "haar"
        if os.environ.get("SCR_FACE") != "haar" and hasattr(cv2, "FaceDetectorYN") and os.path.exists(MODEL):
            try:
                self.yn = cv2.FaceDetectorYN.create(MODEL, "", (w, h), score, 0.3, 50)
                self.kind = "yunet"
            except cv2.error:
                pass
        if self.kind == "haar":
            if not hasattr(cv2, "CascadeClassifier"):  # OpenCV 5 dropped the Haar cascades from the main package
                raise SystemExit(f"no face detector: YuNet model missing ({MODEL}) and this OpenCV {cv2.__version__} has no Haar cascades")
            self.cc =cv2.CascadeClassifier(cv2.data.haarcascades + "haarcascade_frontalface_default.xml")

    def __call__(self, frame):
        W, H = self.w, self.h
        out = []
        if self.kind == "yunet":
            if frame.ndim == 2:
                frame = cv2.cvtColor(frame, cv2.COLOR_GRAY2BGR)
            _, faces = self.yn.detect(frame)
            for f in (faces if faces is not None else []):
                x, y, w, h = (float(v) for v in f[:4])
                eye_y = (f[5] + f[7]) / 2
                # YuNet's box runs from the forehead to the chin (WIDER FACE annotation style).
                out.append({"cx": (x + w / 2) / W, "cy": (y + h / 2) / H, "w": w / W, "top": y / H, "bottom": (y + h) / H,
                            "chin": (y + h) / H, "eyes": float(eye_y) / H, "score": float(f[14])})
        else:
            g = frame if frame.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            for x, y, w, h in self.cc.detectMultiScale(g, 1.1, 5, minSize=(max(24, W // 12),) * 2):
                # The Haar box ends around the lower lip; the chin is ~12 % of the box height further down.
                out.append({"cx": (x + w / 2) / W, "cy": (y + h / 2) / H, "w": w / W, "top": y / H, "bottom": (y + h) / H,
                            "chin": (y + 1.12 * h) / H, "eyes": (y + 0.4 * h) / H, "score": 1.0})
        return out
