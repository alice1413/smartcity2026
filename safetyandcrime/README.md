# 관악 심야귀가 보행 안전공백 지도

Cloudflare Pages 정적 배포 폴더입니다. index.html이 지도 화면이고, crime_context.html은 범죄 현황 맥락 화면입니다.

## 배포 지도 자료

- walk_links_gwanak.geojson.gz: 2026-12-05 최신 UNA 관악 링크와 보행량, 환경시설 링크 공백, 직접 도움시설 보행망 거리
- transit_stops_gwanak.geojson.gz: 지하철역, 심야버스 경유 정류장, 일반 버스정류장
- walk_nodes_gwanak.geojson.gz: 모델 보행링크의 시작·끝 노드
- safety_facilities_gwanak.geojson.gz: 관악구와 300m 주변의 CCTV, 보안등, 비상벨, 안심지킴이집, 경찰거점, 편의점
- gwanak_boundary.geojson.gz: 관악구 경계

브라우저에서 gzip 자료를 풀어 GeoJSON으로 읽습니다. .env 및 원자료는 배포 파일에 포함하지 않습니다.

## 공백 기준

환경시설 공백은 최신 UNA QGIS 링크의 CCTV 수와 보안등 수가 모두 0인 경우입니다. 직접 도움시설 거리는 비상벨·안심지킴이집을 보행망에 연결해 가장 가까운 시설까지 계산합니다. 25m·50m·100m·200m는 공식 안전기준이 아니라 비교 시나리오입니다.

보행량은 링크별 모델 추정치이며, 링크값을 더해 고유 이용자 수로 해석하면 안 됩니다. 시설 위치자료는 실제 작동 여부나 범죄 예방 효과를 증명하지 않습니다.

