/* Live Cloudflare Tunnel toggle button ("Go Live" / "Stop Live") in header. */
(function () {
    'use strict';

    var state = {
        running: false,
        busy: false,
        url: null,
        loginUrl: null,
        qrDataUrl: null
    };

    function isLocalHost() {
        var host = (window.location && window.location.hostname) || '';
        return host === 'localhost' || host === '127.0.0.1' || host === '::1';
    }

    function isSuperAdmin() {
        try {
            return window.PosnicPro && PosnicPro.local && PosnicPro.local.get('usertype') === 'super_admin';
        } catch (e) {
            return false;
        }
    }

    function ensureModal() {
        if (document.getElementById('liveTunnelModal')) return;
        var html = ''
            + '<div class="modal fade" id="liveTunnelModal" tabindex="-1" role="dialog" aria-labelledby="liveTunnelModalLabel" aria-hidden="true">'
            + '  <div class="modal-dialog modal-dialog-centered" role="document" style="max-width:420px;">'
            + '    <div class="modal-content">'
            + '      <div class="modal-header">'
            + '        <h5 class="modal-title" id="liveTunnelModalLabel"><lang class="lang_live_remote_access">Live Remote Access</lang></h5>'
            + '        <button type="button" class="close" data-dismiss="modal" aria-label="Close" data-t-aria-label="lang_close_title">'
            + '          <span aria-hidden="true">&times;</span>'
            + '        </button>'
            + '      </div>'
            + '      <div class="modal-body text-center">'
            + '        <p class="text-muted small mb-2"><lang class="lang_open_this_link_or_scan_the_qr_code_from_yo">Open this link or scan the QR code from your phone over the internet:</lang></p>'
            + '        <div id="live_tunnel_qr_wrap" style="margin:12px auto;min-height:200px;display:flex;align-items:center;justify-content:center;">'
            + '          <img id="live_tunnel_qr" alt="Live POS QR Code" style="width:200px;height:200px;border:1px solid #e5e7eb;border-radius:10px;padding:6px;background:#fff;display:none;">'
            + '        </div>'
            + '        <div class="input-group input-group-sm mb-3">'
            + '          <input type="text" class="form-control" id="live_tunnel_url" readonly style="font-family:monospace;">'
            + '          <div class="input-group-append">'
            + '            <button class="btn btn-outline-primary" type="button" id="live_tunnel_copy_btn"><lang class="lang_copy">Copy</lang></button>'
            + '          </div>'
            + '        </div>'
            + '        <div class="d-flex justify-content-center" style="gap:8px;">'
            + '          <a id="live_tunnel_open_link" href="#" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-outline-secondary"><lang class="lang_open_link">Open link</lang></a>'
            + '          <button type="button" class="btn btn-sm btn-danger" id="live_tunnel_modal_stop_btn"><lang class="lang_stop_live">Stop Live</lang></button>'
            + '        </div>'
            + '      </div>'
            + '    </div>'
            + '  </div>'
            + '</div>';
        $('body').append(html);

        $(document).on('click', '#live_tunnel_copy_btn', function () {
            var val = $('#live_tunnel_url').val() || '';
            if (!val) return;
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(val).then(function () {
                    $('#live_tunnel_copy_btn').text(PosnicPro.i18n.t('lang_copied', 'Copied!'));
                    setTimeout(function () { $('#live_tunnel_copy_btn').text(PosnicPro.i18n.t('lang_copy', 'Copy')); }, 1500);
                }).catch(function () {
                    $('#live_tunnel_url').select();
                });
            } else {
                $('#live_tunnel_url').select();
            }
        });

        $(document).on('click', '#live_tunnel_modal_stop_btn', function () {
            stopTunnel();
        });
    }

    function render() {
        var $btn = $('#live_tunnel_btn');
        var $dot = $('#live_tunnel_dot');
        var $label = $('#live_tunnel_label');
        if (!$btn.length) return;

        $btn.prop('disabled', state.busy);
        if (state.busy) {
            $label.text(state.running ? PosnicPro.i18n.t('lang_stopping', 'Stopping...') : PosnicPro.i18n.t('lang_starting', 'Starting...'));
            return;
        }
        if (state.running && state.url) {
            $btn.removeClass('btn-outline-success').addClass('btn-danger');
            $dot.css('background', '#fef08a');
            $label.text(PosnicPro.i18n.t('lang_stop_live', 'Stop Live'));
        } else {
            $btn.removeClass('btn-danger').addClass('btn-outline-success');
            $dot.css('background', '#16a34a');
            $label.text(PosnicPro.i18n.t('lang_go_live', 'Go Live'));
        }
    }

    function showModal() {
        ensureModal();
        var displayUrl = state.loginUrl || state.url || '';
        $('#live_tunnel_url').val(displayUrl);
        $('#live_tunnel_open_link').attr('href', displayUrl || '#');
        if (state.qrDataUrl) {
            $('#live_tunnel_qr').attr('src', state.qrDataUrl).show();
        } else {
            $('#live_tunnel_qr').hide();
        }
        $('#liveTunnelModal').modal('show');
    }

    function applyData(data) {
        data = data || {};
        state.running = Boolean(data.running);
        state.url = data.url || null;
        state.loginUrl = data.loginUrl || (data.url ? data.url + '/public/login.html' : null);
        state.qrDataUrl = data.qrDataUrl || null;
        render();
    }

    function fetchStatus() {
        if (!window.PosnicPro || !PosnicPro.get) return;
        PosnicPro.get('tunnel/status', function (res) {
            if (res && res.data) applyData(res.data);
        });
    }

    function startTunnel() {
        if (state.busy) return;
        state.busy = true;
        render();
        PosnicPro.post({
            url: 'tunnel/start',
            data: JSON.stringify({})
        }, function (res) {
            state.busy = false;
            if (res && res.data && res.data.url) {
                applyData(res.data);
                showModal();
                if (PosnicPro.alert) PosnicPro.alert('success', PosnicPro.i18n.t('lang_live_tunnel_started', 'Live tunnel started'));
            } else {
                render();
                if (PosnicPro.alert) PosnicPro.alert('error', (res && res.message) || 'Could not start live tunnel.');
            }
        }, function (xhr) {
            state.busy = false;
            render();
            var msg = 'Could not start live tunnel.';
            try {
                var parsed = JSON.parse(xhr.responseText || '{}');
                if (parsed.message) msg = parsed.message;
            } catch (e) { /* keep default */ }
            if (PosnicPro.alert) PosnicPro.alert('error', msg);
        });
    }

    function stopTunnel() {
        if (state.busy) return;
        state.busy = true;
        render();
        PosnicPro.post({
            url: 'tunnel/stop',
            data: JSON.stringify({})
        }, function (res) {
            state.busy = false;
            applyData((res && res.data) || { running: false });
            $('#liveTunnelModal').modal('hide');
            if (PosnicPro.alert) PosnicPro.alert('success', PosnicPro.i18n.t('lang_live_tunnel_stopped', 'Live tunnel stopped'));
        }, function () {
            state.busy = false;
            render();
            if (PosnicPro.alert) PosnicPro.alert('error', PosnicPro.i18n.t('lang_could_not_stop_live_tunnel', 'Could not stop live tunnel.'));
        });
    }

    function init() {
        var $li = $('#live_tunnel_li');
        if (!$li.length) return;
        if (!isLocalHost() || !isSuperAdmin()) return;

        $li.show();
        render();
        fetchStatus();

        $(document).off('click.liveTunnel', '#live_tunnel_btn').on('click.liveTunnel', '#live_tunnel_btn', function () {
            if (state.running) stopTunnel();
            else startTunnel();
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { setTimeout(init, 600); });
    } else {
        setTimeout(init, 600);
    }

    window.PosnicLiveTunnel = {
        start: startTunnel,
        stop: stopTunnel,
        status: fetchStatus,
        showModal: showModal
    };
})();
