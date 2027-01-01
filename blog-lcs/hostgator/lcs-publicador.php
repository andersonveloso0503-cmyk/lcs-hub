<?php
// Publicador do blog da LCS. Fica na public_html da HostGator.
// Busca no GitHub os artigos já aprovados (blog-lcs/lista.json, ramo main) e coloca no site.
// Não recebe nenhum dado de quem acessa, não tem senha e nunca troca arquivo que não foi ele que criou.
declare(strict_types=1);
header('Content-Type: text/plain; charset=utf-8');
header('X-Robots-Tag: noindex');
header('Cache-Control: no-store');

const FONTE = 'https://raw.githubusercontent.com/andersonveloso0503-cmyk/lcs-hub/main/blog-lcs/';
const SITE  = 'https://www.lcsterceirizacaors.com.br/';
$fonte = (PHP_SAPI === 'cli' && getenv('LCS_FONTE')) ? getenv('LCS_FONTE') : FONTE;
$raiz  = __DIR__;
$priv  = dirname($raiz) . '/lcs-publicador-dados';

function fim(string $m, int $c = 200): never { http_response_code($c); echo $m, "\n"; exit; }
function baixa(string $url): ?string {
    $h = curl_init($url);
    curl_setopt_array($h, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 20, CURLOPT_FAILONERROR => true, CURLOPT_USERAGENT => 'lcs-publicador']);
    $r = curl_exec($h);
    return (is_string($r) && strlen($r) < 3000000) ? $r : null;
}
function grava(string $destino, string $dados): bool {
    $t = $destino . '.tmp';
    if (file_put_contents($t, $dados) !== strlen($dados)) { @unlink($t); return false; }
    chmod($t, 0644);
    return rename($t, $destino);
}

if (!is_dir($priv) && !mkdir($priv, 0700, true)) fim('ERRO: sem permissão para criar a pasta de dados.', 500);
$trava = fopen("$priv/trava", 'c');
if (!$trava || !flock($trava, LOCK_EX | LOCK_NB)) fim('Já está rodando.');
$arqEstado = "$priv/estado.json";
$estado = is_file($arqEstado) ? json_decode((string)file_get_contents($arqEstado), true) : [];
if (!is_array($estado)) fim('ERRO: estado.json ilegível.', 500);
if (PHP_SAPI !== 'cli' && is_file("$priv/ultima") && time() - filemtime("$priv/ultima") < 60) fim('Rodou há menos de 1 minuto. Tente de novo daqui a pouco.');
touch("$priv/ultima");

$lista = json_decode(baixa($fonte . 'lista.json?t=' . time()) ?? '', true);
if (!is_array($lista)) fim('ERRO: não consegui ler a lista de artigos no GitHub.', 502);

$indice = json_decode(baixa($fonte . 'indice.json?t=' . time()) ?? '', true);

$log = [];
$noSitemap = [];

// Publica um grupo de arquivos, em ordem. Devolve true se todos estão certos no site.
function publica(array $arquivos): bool {
    global $estado, $raiz, $fonte, $arqEstado, $log;
    foreach ($arquivos as $nome => $sha) {
        if (($estado[$nome] ?? '') === $sha && is_file("$raiz/$nome")) continue;
        if (is_file("$raiz/$nome") && !isset($estado[$nome])) {
            if (hash_file('sha256', "$raiz/$nome") !== $sha) { $log[] = "PULADO: $nome já existe no site e não foi criado por mim."; return false; }
        } else {
            $d = baixa($fonte . 'publicar/' . $nome . '?t=' . substr($sha, 0, 12));
            if ($d === null || !hash_equals($sha, hash('sha256', $d))) { $log[] = "ESPERANDO: $nome ainda não chegou inteiro, tento na próxima."; return false; }
            if (!grava("$raiz/$nome", $d)) { $log[] = "ERRO: não consegui gravar $nome."; return false; }
            $log[] = "PUBLICADO: " . SITE . $nome;
        }
        $estado[$nome] = $sha;
        grava($arqEstado, json_encode($estado, JSON_PRETTY_PRINT));
    }
    return true;
}
$ehSha  = fn($x) => is_string($x) && preg_match('/^[0-9a-f]{64}$/D', $x);
$ehData = fn($x) => is_string($x) && preg_match('/^\d{4}-\d\d-\d\d$/D', $x);

$todos = true;
foreach ($lista as $a) {
    $p = $a['pagina'] ?? ''; $c = $a['capa'] ?? '';
    if (!is_string($p) || !preg_match('/^blog-[a-z0-9-]+\.html$/D', $p) || $c !== substr($p, 0, -5) . '.jpg'
        || !$ehData($a['data'] ?? '') || !$ehSha($a['sha_capa'] ?? '') || !$ehSha($a['sha_pagina'] ?? '')) { $log[] = 'IGNORADO: item inválido na lista.'; $todos = false; continue; }
    if (publica([$c => $a['sha_capa'], $p => $a['sha_pagina']])) $noSitemap[SITE . $p] = $a['data'];
    else $todos = false;
}

// Página Blog: só depois que todos os artigos listados nela já estão no site.
$arqs = is_array($indice) ? ($indice['arquivos'] ?? null) : null;
$valido = is_array($arqs) && $ehData($indice['data'] ?? '') && array_key_last($arqs) === 'blog.html';
foreach ($valido ? $arqs : [] as $n => $h)
    if (!$ehSha($h) || !preg_match('/^(blog|blog-[a-z0-9-]+)\.(html|jpg)$/D', (string)$n) || (str_ends_with($n, '.html') && $n !== 'blog.html')) $valido = false;
if (!$valido) $log[] = 'AVISO: não consegui ler o índice do blog, tento na próxima.';
elseif ($todos && publica($arqs)) $noSitemap[SITE . 'blog.html'] = $indice['data'];

// Páginas de região (portaria-limpeza-*.html), aprovadas do mesmo jeito.
$paginas = json_decode(baixa($fonte . 'paginas.json?t=' . time()) ?? '', true);
if (!is_array($paginas)) { $log[] = 'AVISO: não consegui ler a lista de páginas de região, tento na próxima.'; $paginas = []; }
foreach ($paginas as $a) {
    $p = $a['pagina'] ?? ''; $c = $a['capa'] ?? '';
    if (!is_string($p) || !preg_match('/^portaria-limpeza-[a-z0-9-]+\.html$/D', $p) || $c !== substr($p, 0, -5) . '.jpg'
        || !$ehData($a['data'] ?? '') || !$ehSha($a['sha_capa'] ?? '') || !$ehSha($a['sha_pagina'] ?? '')) { $log[] = 'IGNORADO: página de região inválida na lista.'; continue; }
    if (publica([$c => $a['sha_capa'], $p => $a['sha_pagina']])) $noSitemap[SITE . $p] = $a['data'];
}

$sm = "$raiz/sitemap.xml";
$xml = is_file($sm) ? (string)file_get_contents($sm) : '';
$novo = $xml;
foreach ($noSitemap as $url => $data)
    if (!str_contains($novo, "<loc>$url</loc>") && ($i = strrpos($novo, '</urlset>')) !== false)
        $novo = substr($novo, 0, $i) . "<url><loc>$url</loc><lastmod>$data</lastmod><priority>0.7</priority></url>\n" . substr($novo, $i);
if ($xml === '' && $noSitemap) $log[] = 'ERRO: sitemap.xml não encontrado.';
if ($novo !== $xml) {
    libxml_use_internal_errors(true);
    if (simplexml_load_string($novo) === false) $log[] = 'ERRO: sitemap ficaria inválido, não mexi nele.';
    else { copy($sm, "$priv/sitemap-" . date('Ymd-His') . '.xml'); $log[] = grava($sm, $novo) ? 'SITEMAP atualizado.' : 'ERRO: não consegui gravar o sitemap.'; }
}
fim($log ? implode("\n", $log) : 'Tudo em dia. Nenhum artigo novo.');
