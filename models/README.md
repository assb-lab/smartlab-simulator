# SmartLab 薄膜測定モデル

[smartlab-thin-film.blend](smartlab-thin-film.blend) は部品を個別に編集できる Blender モデルです。開いた直後のビューレイヤー `Goniometer` で内部を観察できます。筐体と開いた扉は `Whole instrument` で表示します。`00 | Kinematic rig` に駆動軸、`07 | Thin-film mechanisms` に追加した機構があります。

[smartlab.glb.gz](smartlab.glb.gz) は同じゼロ姿勢を持つブラウザー用モデルです。gzip を展開すると、形状とマテリアルを内包した glTF 2.0 バイナリになります。各駆動軸の内側で形状をまとめ、締結部品や印字を含む装置を少ない描画呼び出しで表示できるようにしています。

## 機構と座標

元モデルの PhotonMax、HyPix-3000、筐体、光学半径を引き継ぎました。ASC-6 と粉末用支持部を取り外し、左側の半円状 χ ガイド、φ テーブル、Z 台、直交する RxRy 微動ヘッドと薄膜試料を組み込みました。面内ゴニオでは θd の扇形支持体が試料下の旋回軸受を保持し、2θχ の可動アームが受光スリットから検出器までを支持します。

試料表面の中央がシーン原点です。元モデルからの原点移動量は Blender 座標の `(0, +0.120, −1.235) m` です。ゼロ姿勢で焦点は `(−0.300, 0, 0) m`、検出器中心は `(+0.300, 0, 0) m` にあります。ラボ座標の +X は検出器方向、+Y は装置背面、+Z は鉛直上です。Blender 座標はラボ座標に一致し、GLB 座標は `(X, Z, −Y)` です。

| ノード | 親 | ラボ座標での局所変換 | GLB を読み込んだ Three.js での局所変換 |
| --- | --- | --- | --- |
| `SL_OMEGA` | シーン | +Y に ω | `rotation.z = −ω` |
| `SL_THETA_D` | シーン | −Y に θd、θd = 2θ − ω | `rotation.z = +θd` |
| `SL_TWO_THETA_CHI` | `SL_THETA_D` | −Z に 2θχ | `rotation.y = −2θχ` |
| `SL_Z` | シーン | +Z に試料高さ | `position.y = Z_mm / 1000` |
| `SL_CHI` | `SL_Z` | +X に χ | `rotation.x = +χ` |
| `SL_PHI` | `SL_CHI` | −Z に φ | `rotation.y = −φ` |
| `SL_RY` | `SL_PHI` | +Y に Ry | `rotation.z = −Ry` |
| `SL_RX` | `SL_RY` | +X に Rx | `rotation.x = +Rx` |

Three.js の角度はラジアンです。すべての駆動ノードの初期位置と回転はゼロ、スケールは 1 です。`SL_SAMPLE` は `SL_RX` の子で、原点は試料表面、局所 +Y は GLB 上の表面法線です。`SL_SOURCE_FOCUS` と `SL_DETECTOR_CENTER` はそれぞれ `SL_OMEGA` と `SL_TWO_THETA_CHI` に付属する光学基準点です。`SL_ENCLOSURE` は筐体、`SL_GONIO_BASE` は内部の固定機構です。

### Rx・Ry のモーターを見分ける

試料台には直交する2台のモーターがあります。上段の Rx モーターは背面方向、下段の Ry モーターは検出器方向に張り出します。Blender のカメラ `RxRy head | both motor cases` でゼロ姿勢を見ると、Ry が左手前、Rx が右奥に見えます。各ノードはケースと端部のコネクターをまとめ、原点をケース中央に置いています。

| モーターノード | 取り付け先 | ケース中央の親ローカル座標（Blender、mm） |
| --- | --- | --- |
| `SL_RX_MOTOR` | `SL_RY` | (−12, +45, −35) |
| `SL_RY_MOTOR` | `SL_PHI` | (+51, +15, −48) |

### Z 駆動部

正面から見ると、丸いホルダーの下に銀色の円形肩と低い角形胴があります。Z 駆動部はその右下で手前に張り出し、端面の黄・赤の表示が操作者を向きます。提供された正面写真で指定された位置と外形に合わせました。Blender カメラ `Z drive | front of sample holder` で周辺の光学系との位置関係を確認できます。

固定側の台座 `SL_Z_BASE` はシーン直下、ケース `SL_Z_MOTOR` はその子です。ケース中央はラボ座標 (+49, −54, −89) mm にあります。モデル内で Z を ±2 mm 動かすと、ケースと台座は固定され、`SL_Z` の角形胴・円形肩・試料が同じ距離だけ上下します。写真から内部の伝達方式や減速比は特定できません。

### 入射・受光光学系

| 部分 | 再現した外観と資料 |
| --- | --- |
| 入射側 | 交換時と装着後の提供写真を基に、CBO の銀色の上部と濃青の下部、青い引き手、上から挿す Ge(220)×2 モジュールと短い開放 Soller カセット、白いスリット筐体の出口とレールを作成。取扱説明書の印刷版 pp. 13、15、31、40–42 に構成と装着方向の図があります。 |
| 受光側 | カバー挿入時の写真に写る固定部を基に、白い前壁の金属開口、下部の濃青色筐体、受光アダプター、側面の固定具と赤い目印、接続箱とケーブルを作成。取扱説明書 pp. 50–51 にスリットと位置決めレール、pp. 55–57 に光学アダプターの取付、pp. 70、79–81 に検出器アダプターと HyPix の水平ホルダーが掲載されています。測定状態の検出窓とその両側の固定ガイドが見えます。 |

入射部の `SL_INCIDENT_OPTICS` は `SL_OMEGA`、受光部の `SL_RECEIVING_OPTICS` は `SL_TWO_THETA_CHI` に追従します。Blender の近接カメラは `Incident optics | installed cartridge` と `Receiving optics | open detector port` です。ゼロ姿勢の光軸 (y = z = 0) はシャッター出口、Ge・Soller カセット、入射・受光スリット、水平ホルダーの開口を通り、x = +299.5 mm で元モデルの検出窓前面に達します。開口寸法や窓厚は作図寸法です。表示したカートリッジの形状とソフトウェアの走査モードは独立しています。

## 出典と寸法

追加機構の配置と外形は Rigaku *SmartLab Automated Multipurpose X-ray Diffractometer, Instruction Manual* の印刷版 p. 12（面内アーム）、p. 83（χφZ 台）、p. 101（RxRy ヘッド）を参照しています。θd と面内走査面の関係は小林信太郎「薄膜X線測定法 基礎講座 第4回 In-plane 測定」『リガクジャーナル』40(1), 2009, p. 18, 図 11 に対応します。追加部品の外形、モーター、締結、配管、試料外観は模式形状です。薄膜面の表示厚さと回折計算で扱う層厚は独立しています。実機の干渉限界や製造寸法は未校正です。

## 再生成

元ファイルは提供された `SmartLab_ASC6_v3.blend` です。SHA-256 は `d594e0d2d7a0a21afc44862b7ab46e2ce42cedfb7f0edd56261bb1ab7f89271c` です。Blender 5.3.0 で次のコマンドをリポジトリ直下から実行します。元ファイルのパスを手元のファイルに合わせてください。

```sh
blender --background --factory-startup --python-exit-code 1 \
  --python scripts/build_model.py -- \
  --source /path/to/SmartLab_ASC6_v3.blend --output models
```

変換スクリプトは元ファイルの SHA-256 と半径 300 mm の光学基準点を照合し、作業用コピーで左右の初期角 20° をゼロに戻します。生成後の `pnpm test` では、配布 GLB を Three.js で読み込み、複数の姿勢における焦点、検出器中心、試料位置・法線を回折計算と照合します。
