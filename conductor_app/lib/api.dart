import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

/// No usable connection, or the server is busy or failing. The caller keeps its queue and retries later.
class OfflineException implements Exception {
  const OfflineException([this.message = 'No connection']);
  final String message;
  @override
  String toString() => message;
}

/// The server understood the request and refused it. Retrying the same request will not help.
class RejectedException implements Exception {
  const RejectedException(this.status, this.code, this.message);
  final int status;
  final String? code;
  final String message;
  @override
  String toString() => message;
}

class ApiClient {
  ApiClient({required this.baseUrl, required this.client, required this.token, required this.onUnauthorized});

  final String baseUrl;
  final http.Client client;
  final String? Function() token;
  final void Function() onUnauthorized;

  Future<Map<String, dynamic>?> send(String method, String path, [Map<String, dynamic>? body]) async {
    final t = token();
    final request = http.Request(method, Uri.parse('$baseUrl$path'))
      ..headers['content-type'] = 'application/json'
      ..headers['accept'] = 'application/json';
    if (t != null) request.headers['authorization'] = 'Bearer $t';
    if (body != null) request.body = jsonEncode(body);

    http.Response res;
    try {
      res = await http.Response.fromStream(await client.send(request).timeout(const Duration(seconds: 15)));
    } on SocketException {
      throw const OfflineException();
    } on http.ClientException {
      throw const OfflineException();
    } on TimeoutException {
      throw const OfflineException('The server took too long to answer');
    }

    final decoded = res.body.isEmpty ? null : jsonDecode(res.body);
    final json = decoded is Map<String, dynamic> ? decoded : null;
    if (res.statusCode == 401 && path != '/auth/login') {
      onUnauthorized();
      throw const RejectedException(401, 'BAD_TOKEN', 'Session expired. Sign in again to continue; your saved work is kept.');
    }
    if (res.statusCode >= 500 || res.statusCode == 429) {
      throw OfflineException((json?['message'] as String?) ?? 'Server busy');
    }
    if (res.statusCode >= 400) {
      throw RejectedException(res.statusCode, json?['error'] as String?, (json?['message'] as String?) ?? 'Request refused');
    }
    return json;
  }

  Future<Map<String, dynamic>> get(String path) async => (await send('GET', path))!;
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body]) async => (await send('POST', path, body))!;
}
