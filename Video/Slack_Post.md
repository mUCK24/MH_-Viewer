:clapper: *MetaHuman Viewer: Unreal MetaHumans running in the browser*

Here's a 2-minute demo of the viewer we've been building on three.js + WebGPU. Everything in the video is rendered in real time in a browser tab.

*What's in it*
• *Stock three.js vs. our shaders*: the same file under the same lights; only the materials and the hair change
• *Live tuning*: every skin and hair setting is a live shader value, so you can tune the look on the character itself
• *Skin*: subsurface scattering, so shadow edges come out soft and warm
• *Eyes*: refraction through the cornea onto a recessed iris, so the iris has real depth as the camera moves
• *Hair*: the real Unreal groom (~85k strands) instead of hair cards, with strand-based shading
• *The .hair format*: grooms pulled straight out of the Unreal editor and packed for the graphics card (4× less memory, loads in ~0.17 s)
• *Facial hair*: brows, lashes, beard and moustache bound to the skin, so they follow the face

*Status*
So far I've exported only *2 characters* that work with the viewer: *Pia* and *CineMale02*, the two in the video. I'm working on getting the rest of the characters exported and working.

Feedback welcome :pray:
