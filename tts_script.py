#!/usr/bin/env python3
"""
Coqui TTS Service for Hospital Voice Assistant
Converts text to speech using local GPU acceleration
"""

import sys
import os
from TTS.api import TTS

def synthesize_speech(text, output_path):
    """
    Convert text to speech using Coqui TTS
    
    Args:
        text: Text to convert to speech
        output_path: Path where the WAV file should be saved
    """
    try:
        print(f"[TTS] Initializing TTS model...", file=sys.stderr)
        
        # Initialize TTS with a fast, good quality model
        # Using tacotron2-DDC for quality, but you can switch to faster models
        tts = TTS(
            model_name="tts_models/en/ljspeech/tacotron2-DDC",
            progress_bar=False,
            gpu=True  # Use GPU acceleration on RTX 3050
        )
        
        print(f"[TTS] Generating speech for: {text[:50]}...", file=sys.stderr)
        
        # Generate speech
        tts.tts_to_file(
            text=text,
            file_path=output_path
        )
        
        print(f"[TTS] Speech generated successfully: {output_path}", file=sys.stderr)
        return 0
        
    except Exception as e:
        print(f"[TTS] Error: {str(e)}", file=sys.stderr)
        return 1

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python3 tts_service.py <text> <output_path>", file=sys.stderr)
        sys.exit(1)
    
    text = sys.argv[1]
    output_path = sys.argv[2]
    
    exit_code = synthesize_speech(text, output_path)
    sys.exit(exit_code)