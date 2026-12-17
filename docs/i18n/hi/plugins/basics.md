---
title: "बेसिक प्लगइन - बेस मैनेजमेंट, चैनल रूटिंग और क्रॉसओवर - EffeTune"
description: "वॉल्यूम, बैलेंस, पोलैरिटी और रूटिंग के टूल, सबवूफ़र के लिए Bass Management और मल्टी-एम्प स्पीकर सिस्टम के लिए FIR Crossover और Channel Divider शामिल हैं।"
lang: hi
---

# बेसिक ऑडियो प्लगइन

ये आपके music playback के बुनियादी पहलुओं को समायोजित करने वाले जरूरी tools हैं। Volume, balance और listening experience की मूल सेटिंग्स को नियंत्रित करने में ये plugin मदद करते हैं।

## प्लगइन सूची

- [Bass Management](#bass-management) - managed bass और LFE को चुने हुए subwoofer outputs पर भेजता है
- [Channel Divider](#channel-divider) - stereo audio को frequency bands में बांटकर stereo output pairs पर भेजता है
- [DC Offset](#dc-offset) - constant DC offset जोड़ता या ठीक करता है
- [FIR Crossover](#fir-crossover) - FIR फ़िल्टर से stereo signal को तीखी slope वाले bands में बाँटता है
- [Matrix](#matrix) - audio channels को flexible control के साथ route और mix करता है
- [MultiChannel Panel](#multichannel-panel) - कई audio channels को individual settings से नियंत्रित करता है
- [Mute](#mute) - audio output को silent करता है
- [Polarity Inversion](#polarity-inversion) - correction या special routing cases के लिए signal polarity flips करता है
- [Stereo Balance](#stereo-balance) - आपके संगीत का left-right balance समायोजित करता है
- [Volume](#volume) - music कितनी loud बजेगी, यह नियंत्रित करता है

<!-- spectrum-overlay -->
## स्पेक्ट्रम ओवरले

किसी समर्थित ग्राफ़ में स्पेक्ट्रम आइकन दबाकर After, Before + After और Off के बीच क्रम से बदलें। After में केवल प्रोसेसिंग के बाद का स्पेक्ट्रम नीली लाइन के रूप में दिखता है। Before + After में प्रोसेसिंग से पहले और बाद के स्पेक्ट्रम के बीच का बदलाव भरा जाता है: प्रोसेसिंग के बाद जिन फ़्रीक्वेंसी का स्तर बढ़ा है वे गर्म रंग में, जिनका स्तर घटा है वे नीले रंग में दिखती हैं, और ग्रे लाइन After स्पेक्ट्रम दिखाती है। इनपुट और आउटपुट स्पेक्ट्रम प्लेबैक के एक ही क्षण से लिए जाते हैं, इसलिए तुलना में वही ऑडियो मेल खाता है। **सामान्य** मोड में 1/12-ऑक्टेव स्मूदिंग लागू होती है; **उच्च गुणवत्ता** मोड कम फ़्रीक्वेंसी का अधिक बारीकी से विश्लेषण करता है। सुनते समय इस तुलना से देखें कि हर समायोजन बास, मिड्स और हाईज़ को कैसे बदलता है। स्पेक्ट्रम के स्तर ग्राफ़ के दाईं ओर dBFS स्केल पर पढ़ें। यह ग्राफ़ के gain scale से अलग है; 0 dBFS डिजिटल full-scale reference है और कम मान शांत स्तर दिखाते हैं। विन्यास में ओवरले स्पेक्ट्रम गुणवत्ता के लिए **सामान्य** या **उच्च गुणवत्ता**, और प्रदर्शन के लिए **तात्कालिक मान** या **पीक होल्ड** चुनें। पीक होल्ड हाल के अधिकतम स्तरों को दिखाता रहता है और फिर उन्हें धीरे-धीरे कम करता है। After में केवल प्रोसेसिंग के बाद का स्पेक्ट्रम लिया जाता है; Off में डेटा लेना और चित्रण दोनों बंद हो जाते हैं।

## Bass Management

Bass Management चुने हुए main channels का low-frequency भाग और dedicated LFE input चुने हुए subwoofer outputs पर भेजता है। **Managed** channel अपने main output पर high frequencies रखता है और bass subwoofers को भेजता है। यह main speakers और एक या अधिक subwoofers वाले multichannel bus के लिए है और WASM DSP engine की आवश्यकता है।

जब तक आप कोई **Sub Outputs** नहीं चुनते, Bass Management bass को अलग करके subwoofers तक नहीं भेजता; input channels बिना crossover के pass होते हैं। नई instance में actual bus channels **Managed** होते हैं और कोई **Sub Outputs** चयनित नहीं होता।

effect bus routing में **All** चुनें और सभी main speakers तथा subwoofers के लिए पर्याप्त output channels सेट करें। तालिका input role और subwoofer outputs दिखाती है। कोई subwoofer output **Full Range** या **Managed** main नहीं हो सकता। **LFE** input और subwoofer output का channel number एक हो सकता है; output बनाने से पहले input लिया जाता है, इसलिए वह केवल एक बार भेजा जाता है।

### साउंड समायोजन गाइड

- stereo और दो subwoofers के लिए चार channels इस्तेमाल करें: 1/2 को **Managed** करें और 3/4 को **Sub Outputs** चुनें। उनकी roles अपने-आप **LFE** हो जाती हैं; हर main-to-subwoofer route को रखने या **OFF** करने के लिए Matrix का उपयोग करें।
- surround सामग्री में केवल वास्तविक mains को **Managed** और source LFE channel को **LFE** बनाएं। हर managed channel के लिए 80 Hz और 24 dB/oct से शुरू करें; main speaker का bass सीमित हो तो frequency बढ़ाएं और overlap कम करने के लिए Slope बढ़ाएं।
- कई subwoofers में समान electrical division combined signal peaks को नहीं रोकती। जरूरत हो तो **Headroom** घटाएं, बाद का meter देखें और peak control के लिए chain के अंत में Brickwall Limiter लगाएं। **LFE Gain** तभी उपयोग करें जब source chain ने वांछित LFE adjustment पहले न किया हो।
- Bass Management के बाद subwoofer-specific high-pass, EQ या polarity रखें; फिर MultiChannel Panel में trim, mute/solo और 30 ms तक delay समायोजित करें।

### पैरामीटर

- **Phase**: **IIR** कम latency देता है और crossover के पास phase बदलता है। **Linear** split को समय में align करता है, लेकिन visible latency और pre-ringing दे सकता है.
- **Taps**: Linear के लिए 8192, 16384 या 32768 चुनें। अधिक Taps bass और steep Slope की accuracy बढ़ाते हैं, पर preparation और latency बढ़ती है। आरंभिक value 16384 है।
- **Headroom** सभी outputs को समान रूप से attenuate करता है। **Bass Gain** **Managed** से अलग bass और **LFE Gain** **LFE** input को subwoofer mix से पहले समायोजित करते हैं।
- **Channel Role**: **Full Range** source को main output पर रखता है; **Managed** highs को main पर और bass को subs पर भेजता है; **LFE** source को केवल subs पर भेजता है; **Unused** सामान्यतः subwoofer output के लिए input reserve करता है।
- **Crossover Frequency** प्रत्येक **Managed** channel के लिए 20–300 Hz है; अधिक value अधिक bass sub को भेजती है। **Slope** 24/48/96 dB/oct है; अधिक value overlap घटाती है।
- **Sub Outputs** प्रत्येक **Managed** या **LFE** के outputs चुनता है। channel चुनने पर उसका **Channel Role** **LFE** हो जाता है। नए चुने output पर bus के सभी inputs से normal polarity में **ON** routes शुरू होते हैं; अलग route बंद करने के लिए Matrix इस्तेमाल करें। कोई **Sub Outputs** न होने पर bass को अलग करना और subwoofers तक भेजना रुक जाता है, और input channels बिना crossover के pass होते हैं। **LFE Low-pass**, **LFE Frequency**, **LFE Slope** वैकल्पिक रूप से LFE को 20–300 Hz और 24/48/96 dB/oct पर सीमित करते हैं; पहले अलग किए main bass पर दोबारा filter नहीं लगाते।
- **ON** और **Ø**: channel table के हर cell में **ON** उस **Managed** या **LFE** input को चुने हुए subwoofer output पर भेजता है। **Ø** केवल input से subwoofer तक के उसी path की polarity उलटता है, जिससे उसे measurement या सुनने के परिणाम के अनुसार मिलाया जा सके। **Ø** केवल **ON** चुने रहने पर उपलब्ध है; **ON** बंद करने पर **Ø** भी बंद हो जाता है। इससे input का main output नहीं बदलता।

### डिस्प्ले और स्थिति

- routing summary हर subwoofer को feed करने वाले inputs दिखाता है। level बढ़ाने से पहले, खासकर channel count बदलने पर इसे देखें। **Managed** चुनने पर active high-pass और low-pass responses दिखते हैं, ideal curve नहीं।
- status mode, Linear preparation और samples/ms में effective latency दिखाता है।
- ग्राफ़ पर माउस घुमाएं, या टच करके ड्रैग करें, ताकि उस बिंदु के values पढ़े जा सकें।

### फ़िल्टर तैयारी
Linear settings बदलने पर sound थोड़ी देर घट या रुक सकता है। तैयारी विफल हो तो **Taps** घटाकर फिर कोशिश करें। पिछली configuration उपलब्ध न हो तो normal mains matching delay के साथ pass होते हैं, reserved sub outputs silent रहते हैं और तैयारी तक LFE नहीं बजता।

### Bypass और calibration

- host bypass original audio और channel assignment लौटाता है; Bass Management routing, protection और alignment नहीं रहते। wiring रखते हुए compare या mute के लिए बाद में MultiChannel Panel उपयोग करें। बाद का IIR high-pass/EQ या relative delay पूरे Linear system की phase बदलता है, इसलिए calibrated chain को एक preset में रखें।

## Channel Divider

यह specialized tool आपके stereo signal को अलग frequency bands में बांटता है और हर band को अलग stereo output pair पर route करता है। multi-amplifier, multi-speaker या custom crossover playback setups के लिए उपयोगी है।

इस effect का उपयोग करने के लिए desktop app इस्तेमाल करें, audio settings में output channels की संख्या 4 से 16 के बीच कोई even संख्या सेट करें, और effect bus routing में channel को "All" पर सेट करें।

### कब उपयोग करें
- multi-channel audio outputs (4 से 16 तक even channels) इस्तेमाल करते समय
- custom frequency-based channel routing बनाने के लिए
- multi-amplifier या multi-speaker setups के लिए

### पैरामीटर
- **Band Count** - बनाए जाने वाले frequency bands की संख्या (2-4 bands)
  - 2 bands: Low/High split, 4 output channels चाहिए
  - 3 bands: Low/Mid/High split, 6 output channels चाहिए
  - 4 bands: Low/Mid-Low/Mid-High/High split, 8 output channels चाहिए
  - Band Count अधिकतम चार bands तक सीमित है; अधिक output channels से अतिरिक्त bands नहीं जुड़ते

- **Crossover Frequencies** - bands के बीच audio कहां split होगा, यह तय करती हैं
  - F1: पहला crossover point
  - F2: दूसरा crossover point (3+ bands के लिए)
  - F3: तीसरा crossover point (4 bands के लिए)
  - हर crossover 10 Hz से 40000 Hz तक set किया जा सकता है
  - plugin F1, F2 और F3 को कम से कम 1 Hz separation के साथ ascending order में रखता है

- **Slopes** - bands कितनी sharpness से अलग होंगे, यह नियंत्रित करता है
  - Options: -12dB से -96dB per octave
  - steeper slopes साफ separation देते हैं
  - lower slopes अधिक natural transitions देते हैं

### तकनीकी नोट्स
- केवल पहले दो input channels process करता है
- output channels 4 से 16 के बीच even संख्या होने चाहिए
- हर band original stereo pair बनाए रखता है: 2-band mode में Low channels 1-2 और High channels 3-4 पर जाता है; 3-band mode channels 1-2, 3-4 और 5-6 इस्तेमाल करता है; 4-band mode channels 1-2, 3-4, 5-6 और 7-8 इस्तेमाल करता है
- high-quality Linkwitz-Riley crossover filters इस्तेमाल करता है

### दृश्य प्रदर्शन
- ग्राफ़ हर output band की frequency response दिखाता है।
- ग्राफ़ पर माउस घुमाएं, या टच करके ड्रैग करें, ताकि उस बिंदु के values पढ़े जा सकें।

## DC Offset

यह utility ऐसे signal को ठीक करने के लिए है जिसकी waveform zero line से हटकर बैठी हो। अधिकतर listeners को इसे 0.0 पर ही छोड़ना चाहिए, लेकिन unusual files या processing chains में DC offset हो तो यह मदद कर सकता है।

### कब उपयोग करें
- जब audio में constant DC bias हो या दूसरे processing के बाद clicks/headroom problems पैदा हों
- जब diagnostic tool या meter दिखाए कि waveform zero से shift है
- normal listening में इसे 0.0 पर छोड़ें

### पैरामीटर
- **Offset** - हर sample में constant value जोड़ता है (-1.0 से +1.0)
  - 0.0: कोई offset नहीं
  - positive values signal को ऊपर shift करती हैं
  - negative values signal को नीचे shift करती हैं
  - correction की जरूरत हो तो बहुत छोटे adjustments करें

## FIR Crossover

FIR Crossover stereo input को दो, तीन या चार bands में बाँटकर हर band को अलग output pair में भेजता है। यह 4 से 16 तक even output channels वाले desktop systems के लिए है और केवल WASM DSP के साथ काम करता है। Band Count अधिकतम चार bands तक सीमित है, इसलिए effect अधिकतम channels 1-8 का उपयोग करता है।

जब इफ़ेक्ट को दो चैनल मिलते हैं, तो ऑडियो बिना किसी बदलाव के आगे भेजा जाता है।

FIR design पारंपरिक filters की resonance के बिना बहुत तीखी slopes देता है। Minimum Phase एक causal crossover construction इस्तेमाल करता है जो bands को फिर से जोड़ने की क्षमता बनाए रखता है; Linear Phase निश्चित latency के बदले symmetric phase response देता है।

### उपयोग गाइड

- default values से शुरू करें और Crossover Frequencies को अपने speakers की ranges के अनुसार रखें।
- outputs सबसे नीचे वाले band से सबसे ऊपर वाले band तक क्रम में होते हैं; हर band एक stereo pair लेता है।
- सामान्य setup के लिए 48 से 96 dB/oct आज़माएँ। अधिक तीखी slopes को प्रायः अधिक Taps चाहिए।
- कम latency के लिए Minimum Phase, या phase alignment महत्वपूर्ण हो तो Linear Phase चुनें।
- multichannel routing जाँचते समय speakers की सुरक्षा के लिए volume कम रखें।

### Parameters

- **Phase**: **Minimum Phase** या **Linear Phase** चुनता है।
- **Taps**: FIR फ़िल्टर की लंबाई 512 से 131072 टैप तक चुनें। हर अगले विकल्प में टैप की संख्या दोगुनी होती है। ज़्यादा टैप से कम आवृत्तियों पर रिज़ॉल्यूशन बेहतर होता है और तीखी ढलान तय मान के ज़्यादा करीब आती है। साथ ही मेमोरी का इस्तेमाल, फ़िल्टर तैयार करने का समय और Linear Phase में देरी बढ़ती है।
- **Latency**: 0, 128, 256, 512 या 1024 samples की घोषित latency जोड़ता है।
- **Band Count**: दो, तीन या चार bands चुनता है, जिनके लिए क्रमशः 4, 6 या 8 output channels चाहिए।
- **Crossover Frequencies**: bands के बीच boundaries को बढ़ते क्रम में तय करता है।
- **Slope**: हर crossover के लिए 24 से 384 dB/oct चुनता है।

### Display को समझना

- graph frequency के साथ हर band का target response दिखाता है।
- हर रंग उस band के output pair को दर्शाता है।
- status line latency और filter resolution दिखाती है, या channel count असंगत होने पर चेतावनी देती है।
- ग्राफ़ पर माउस घुमाएं, या टच करके ड्रैग करें, ताकि उस बिंदु के values पढ़े जा सकें।

## Matrix

यह channel routing tool unusual speaker या headphone channel layouts ठीक करने, channels swap करने, channels combine करने, या एक channel को एक से अधिक available output पर भेजने के लिए है।

### कब उपयोग करें
- channels के बीच custom routing बनाने के लिए
- जब signals को खास तरीकों से mix या split करना हो
- जब left/right या multi-channel playback गलत speakers से आ रहा हो
- stereo को mono में combine करने या किसी channel को दूसरे available output पर duplicate करने के लिए

### विशेषताएं
- 16 channels तक के लिए flexible routing matrix
- किसी भी input/output pair के बीच individual connection control
- हर connection के लिए phase inversion options
- सहज configuration के लिए visual matrix interface

### यह कैसे काम करता है
- हर connection point input row से output column तक routing दिखाता है
- active connections channels के बीच signal flow करने देते हैं
- phase inversion option signal polarity को reverse करता है
- एक output पर कई input connections हों तो वे साथ mix होते हैं
- कई inputs एक ही output पर भेजे जाएं तो उनके levels जुड़ते हैं, इसलिए volume घटाने की जरूरत पड़ सकती है
- Matrix अपने-आप extra output channels नहीं बनाता; यह केवल अभी उपलब्ध channels के भीतर audio route करता है

### व्यावहारिक उपयोग
- available channels के भीतर custom downmixing, channel swapping या routing
- left और right को mono में combine करना
- किसी channel को दूसरे available output पर duplicate करना
- unusual multi-channel playback layouts ठीक करना

## MultiChannel Panel

इस पैनल में आप अधिकतम 16 ऑडियो चैनलों के लिए वॉल्यूम, म्यूट, सोलो, डिले और पोलैरिटी की सेटिंग अलग-अलग बदल सकते हैं। हर चैनल का अपना लेवल मीटर है।

नीचे छिपे चैनल देखने के लिए पैनल के अंदर स्क्रॉल करें।

### कब उपयोग करें
- multi-channel audio (16 channels तक) के साथ काम करते समय
- अलग channels के बीच custom volume balance बनाने के लिए
- किसी खास channel पर individual delay लगाने की जरूरत हो
- कई channels के levels एक साथ monitor करने के लिए

EffeTune में आप [ध्वनिक मापन से स्पीकरों का वॉल्यूम, डिले और सापेक्ष पोलैरिटी सेट कर सकते हैं](../measurement.md#स्पीकरों-का-वॉल्यूम-और-आवाज़-पहुँचने-का-समय-मिलाना)।

### विशेषताएं
- 16 audio channels तक individual controls
- दृश्य निगरानी के लिए peak hold वाले रीयल-टाइम level meters
- grouped parameter changes के लिए channel linking

### पैरामीटर

#### प्रति-चैनल नियंत्रण
- **Mute (M)** - individual channels को silent करता है
  - हर channel के लिए on/off toggle
  - solo feature के साथ मिलकर काम करता है

- **Solo (S)** - individual channels को isolate करता है
  - किसी भी channel को solo करने पर केवल soloed channels बजते हैं
  - कई channels एक साथ solo किए जा सकते हैं

- **Ø** - चैनल के सिग्नल की पोलैरिटी उलटता है। यह आयताकार बटन **M** और **S** के दाईं ओर है और शुरू में बंद रहता है। लिंक किए गए चैनलों पर भी इसे अलग-अलग सेट कर सकते हैं।

- **Volume** - individual channel loudness समायोजित करता है (-20dB से +10dB)
  - slider या direct value input से fine control
  - linked channels में समान volume रहता है

- **Delay** - individual channels में time delay जोड़ता है (0-30ms)
  - milliseconds में precise delay control
  - channels के बीच time-alignment के लिए उपयोगी
  - channels के बीच phase adjustment की अनुमति देता है

#### चैनल लिंकिंग
- **Link** - बगल के चैनलों पर म्यूट, सोलो, वॉल्यूम और डिले की सेटिंग एक साथ बदलता है
  - stereo pairs या multi-channel groups के लिए उपयोगी

### विज़ुअल मॉनिटरिंग
- रीयल-टाइम level meters मौजूदा signal strength दिखाते हैं
- peak hold indicators अधिकतम levels दिखाते हैं
- peak levels का स्पष्ट संख्यात्मक dB readout
- levels पहचानने के लिए रंग-कोडित meters:
  - हरा: सुरक्षित levels
  - पीला: maximum के करीब
  - लाल: maximum level के पास या उसी पर

### व्यावहारिक उपयोग
- surround sound या multi-speaker playback balance करना
- speakers अलग दूरी पर हों तो speaker timing match करना
- किसी एक स्पीकर की पोलैरिटी उलटकर सभी स्पीकरों की मिली-जुली आवाज़ की तुलना करना
- setup के दौरान individual speakers को अस्थायी रूप से mute या solo करना
- आसान adjustment के लिए stereo pairs या speaker groups link करना

## Mute

यह simple utility buffer को zeros से भरकर सभी audio output को silent करती है। audio signals को तुरंत mute करने के लिए उपयोगी है।

### कब उपयोग करें
- fade के बिना audio तुरंत silent करने के लिए
- silent sections या pauses के दौरान
- unwanted noise output रोकने के लिए

## Polarity Inversion

यह utility audio signal की polarity flip करती है। सभी channels invert करने से आम तौर पर अकेले सुनाई देने वाला फर्क नहीं पड़ता, लेकिन अगर कोई speaker, cable या channel opposite polarity में wired लगता हो तो यह मदद कर सकता है।

suspected left/right या multi-channel polarity mismatch ठीक करने के लिए effect की common routing settings में processed channels सीमित करें और केवल affected channel invert करें।

### कब उपयोग करें
- जब center image weak, hollow या spread out लगे क्योंकि किसी channel की polarity उलटी हो सकती है
- playback setup में speaker, cable या channel polarity जांचने या ठीक करने के लिए
- routing या stereo effects के साथ उपयोग करते समय, जहां किसी एक channel की polarity reverse करनी हो

## Stereo Balance

यह तय करता है कि संगीत आपके left और right speakers या headphones में कैसे बंटे। uneven stereo ठीक करने या अपनी पसंद की sound placement बनाने के लिए उपयोगी है।

### सुनने के अनुभव को बेहतर बनाने की गाइड
- संतुलित स्थिति:
  - natural stereo के लिए center position
  - दोनों कानों में equal volume
  - अधिकतर music के लिए best
- समायोजित संतुलन:
  - room acoustics की भरपाई करें
  - hearing differences के लिए adjust करें
  - पसंदीदा sound stage बनाएं

### पैरामीटर
- **Balance** - left-right distribution नियंत्रित करता है (-100% से +100%)
  - Center (0%): दोनों sides में बराबर
  - Left (-100%): left में ज्यादा sound
  - Right (+100%): right में ज्यादा sound

### विज़ुअल डिस्प्ले
- उपयोग में आसान slider
- स्पष्ट संख्या display
- stereo position का दृश्य संकेतक

### अनुशंसित उपयोग

1. सामान्य श्रवण
   - balance centered रखें (0%)
   - stereo uneven लगे तो adjust करें
   - subtle adjustments इस्तेमाल करें

2. हेडफोन से सुनना
   - comfort के लिए fine-tune करें
   - hearing differences की भरपाई करें
   - पसंदीदा stereo image बनाएं

3. स्पीकर से सुनना
   - room setup के अनुसार adjust करें
   - listening position के लिए balance करें
   - room acoustics की भरपाई करें

## Volume

यह simple लेकिन जरूरी control तय करता है कि आपका संगीत कितनी loud बजे। अलग-अलग स्थितियों के लिए सही listening level पाने में उपयोगी है।

### सुनने के अनुभव को बेहतर बनाने की गाइड
- अलग-अलग सुनने की स्थितियों के लिए adjust करें:
  - काम करते समय पृष्ठभूमि संगीत
  - ध्यान से सुनने के सत्र
  - देर रात शांत सुनना
- volume को आरामदायक स्तर पर रखें ताकि ये समस्याएँ न हों:
  - सुनने की थकान
  - ध्वनि विकृति
  - संभावित श्रवण क्षति

### पैरामीटर
- **Volume** - कुल loudness नियंत्रित करता है (-60dB से +24dB)
  - कम मान: playback शांत होता है
  - अधिक मान: playback तेज़ होता है
  - 0dB: मूल volume level

याद रखें: ये basic controls अच्छी sound की नींव हैं। अधिक complex effects इस्तेमाल करने से पहले इन्हीं adjustments से शुरुआत करें!
