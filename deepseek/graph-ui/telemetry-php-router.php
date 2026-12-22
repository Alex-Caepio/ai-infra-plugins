<?php
// Preserve the built-in server's static file handling and otherwise call the
// project's own front controller, with telemetry bootstrapped first.
$docroot = realpath($_SERVER['DOCUMENT_ROOT']);
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH);
$file = $docroot && is_string($path) ? realpath($docroot . '/' . rawurldecode($path)) : false;
if ($file && str_starts_with($file, $docroot . DIRECTORY_SEPARATOR) && is_file($file) && !str_ends_with($file, '.php')) {
    return false;
}
// Treat the development tracing header transparently on a preflight: the app
// still decides whether the origin, method and other headers are permitted.
$requested = array_filter(array_map('trim', explode(',', strtolower($_SERVER['HTTP_ACCESS_CONTROL_REQUEST_HEADERS'] ?? ''))));
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS' && in_array('traceparent', $requested, true)) {
    $_SERVER['HTTP_ACCESS_CONTROL_REQUEST_HEADERS'] = implode(', ', array_diff($requested, ['traceparent']));
    header_register_callback(static function (): void {
        $allowedOrigin = null;
        $allowedHeaders = null;
        foreach (headers_list() as $header) {
            if (stripos($header, 'Access-Control-Allow-Origin:') === 0) $allowedOrigin = trim(substr($header, 28));
            if (stripos($header, 'Access-Control-Allow-Headers:') === 0) $allowedHeaders = trim(substr($header, 29));
        }
        if (http_response_code() < 400 && $allowedOrigin &&
            ($allowedOrigin === '*' || $allowedOrigin === ($_SERVER['HTTP_ORIGIN'] ?? '')) &&
            !in_array('traceparent', array_map('trim', explode(',', strtolower($allowedHeaders ?? ''))), true)) {
            header('Access-Control-Allow-Headers: ' . ($allowedHeaders ? $allowedHeaders . ', ' : '') . 'traceparent');
        }
    });
}
$_SERVER['SCRIPT_FILENAME'] = $docroot . '/index.php';
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = '/index.php';
if ($prepend = getenv('GRAPH_MAP_PHP_PREPEND')) {
    require_once $prepend;
}
require $docroot . '/index.php';
